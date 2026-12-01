import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BaseStack } from '../lib/base-stack';
import { SagaStack } from '../lib/saga-stack';

const app = new App();
const env = { account: '088674918891', region: 'us-east-2' };
const base = new BaseStack(app, 'TestBase', { env });
const saga = new SagaStack(app, 'TestSaga', { env, base });
const template = Template.fromStack(saga);

function definitionFor(machineName: string): string {
  const machines = template.findResources('AWS::StepFunctions::StateMachine');
  const selected = Object.values(machines).find(
    (resource: any) => resource.Properties?.StateMachineName === machineName
  ) as any;
  if (!selected) throw new Error(`No se encontro la maquina ${machineName}`);
  const def = selected.Properties.DefinitionString;
  if (typeof def === 'string') return def;
  if (def && Array.isArray(def['Fn::Join']?.[1])) {
    return def['Fn::Join'][1].map((part: unknown) => (typeof part === 'string' ? part : JSON.stringify(part))).join('');
  }
  return JSON.stringify(def);
}

function policyFor(functionName: string): any {
  const policies = template.findResources('AWS::IAM::Policy');
  const entry = Object.entries(policies).find(([logicalId]) => logicalId.includes(functionName));
  expect(entry).toBeDefined();
  return entry![1];
}

function policyTextFor(functionName: string): string {
  const policies = template.findResources('AWS::IAM::Policy');
  const entry = Object.entries(policies).find(([logicalId]) => logicalId.includes(functionName));
  return entry ? JSON.stringify(entry[1]) : '';
}

test('declara EnergyShark-BuyerSwapSaga STANDARD con los seis estados de ADR 0007', () => {
  template.resourceCountIs('AWS::StepFunctions::StateMachine', 2);
  template.hasResourceProperties('AWS::StepFunctions::StateMachine', {
    StateMachineName: 'EnergyShark-BuyerSwapSaga',
    StateMachineType: 'STANDARD',
    TracingConfiguration: { Enabled: true }
  });

  const asl = definitionFor('EnergyShark-BuyerSwapSaga');
  for (const state of ['Verificar', 'RevisarPlazo', 'Aceptar', 'Reconciliar', 'Rechazado', 'Liquidado']) {
    expect(asl).toContain(`"${state}"`);
  }
  expect(asl).toContain('"TimeoutSeconds":1500');
  expect(asl).toContain('waitForTaskToken');
  expect(asl).toContain('"TimeoutSecondsPath":"$.deadlineCheck.acceptTimeoutSeconds"');
  expect(asl).toContain('WalletRetryableError');
  expect(asl).toContain('WalletPermanentError');
  expect(asl).toContain('States.Timeout');
  expect(asl).toContain('$.reconciliation.status');
});

test('exporta el ARN de la maquina del comprador', () => {
  template.hasOutput('BuyerSagaStateMachineArn', {
    Export: { Name: 'EnergyShark-BuyerSagaStateMachineArn' }
  });
});

test('permisos minimos: solo Aceptar toca DynamoDB y solo las Lambdas que lo usan leen cada secreto', () => {
  const verificar = policyTextFor('BuyerVerificarFn');
  expect(verificar).not.toContain('secretsmanager:');
  expect(verificar).not.toContain('dynamodb:');

  const revisarPlazo = policyTextFor('BuyerRevisarPlazoFn');
  expect(revisarPlazo).not.toContain('secretsmanager:');
  expect(revisarPlazo).not.toContain('dynamodb:');

  const aceptar = JSON.stringify(policyFor('BuyerAceptarFn'));
  expect(aceptar).toContain('WalletApiKey');
  expect(aceptar).toContain('dynamodb:PutItem');
  expect(aceptar).toContain('dynamodb:GetItem');
  expect(aceptar).toContain('states:SendTaskSuccess');
  expect(aceptar).toContain('states:SendTaskFailure');

  const reconciliar = JSON.stringify(policyFor('BuyerReconciliarFn'));
  expect(reconciliar).toContain('WalletApiKey');
  expect(reconciliar).not.toContain('dynamodb:');
  expect(reconciliar).not.toContain('states:SendTask');

  const resultado = JSON.stringify(policyFor('BuyerResultadoFn'));
  expect(resultado).toContain('InternalHmacSecret');
  expect(resultado).not.toContain('WalletApiKey');
  expect(resultado).not.toContain('dynamodb:');
});

test('el comodin Resource "*" queda solo en los callbacks SendTask de Aceptar', () => {
  const policy = policyFor('BuyerAceptarFn');
  const wildcards = (policy.Properties.PolicyDocument.Statement as any[]).filter((st) => st.Resource === '*');
  expect(wildcards).toHaveLength(1);
  expect(JSON.stringify(wildcards[0].Action)).toContain('states:SendTaskSuccess');
  expect(JSON.stringify(wildcards[0].Action)).toContain('states:SendTaskFailure');

  const definition = JSON.stringify(template.toJSON());
  expect(definition).not.toContain('BUYER_SAGA_STATE_MACHINE_ARN');
});
