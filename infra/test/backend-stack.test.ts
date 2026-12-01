import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { BackendStack } from '../lib/backend-stack';
import { BaseStack } from '../lib/base-stack';
import { SagaStack } from '../lib/saga-stack';

const app = new App({ context: { ec2InstanceType: 't3.micro', ec2KeyPairName: 'llave E0 arq' } });
const env = { account: '088674918891', region: 'us-east-2' };
const base = new BaseStack(app, 'TestBase', { env });
const saga = new SagaStack(app, 'TestSaga', { env, base });
const template = Template.fromStack(new BackendStack(app, 'TestBackend', { env, saga }));

test('la instancia es t3.micro con IMDSv2 obligatorio', () => {
  template.hasResourceProperties('AWS::EC2::Instance', {
    InstanceType: 't3.micro',
    KeyName: 'llave E0 arq'
  });
  template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
    LaunchTemplateData: Match.objectLike({ MetadataOptions: { HttpTokens: 'required' } })
  });
});

test('el security group abre solo 22, 80 y 443', () => {
  const groups = Object.values(template.findResources('AWS::EC2::SecurityGroup')) as any[];
  expect(groups).toHaveLength(1);
  const rules = groups[0].Properties.SecurityGroupIngress;
  expect(rules.map((r: any) => r.FromPort).sort((a: number, b: number) => a - b)).toEqual([22, 80, 443]);
  rules.forEach((r: any) => {
    expect(r.IpProtocol).toBe('tcp');
    expect(r.CidrIp).toBe('0.0.0.0/0');
  });
});

test('el rol lee ECR y consume la política de la saga', () => {
  template.hasResourceProperties('AWS::IAM::Role', {
    AssumeRolePolicyDocument: Match.objectLike({
      Statement: [Match.objectLike({ Principal: { Service: 'ec2.amazonaws.com' } })]
    }),
    ManagedPolicyArns: Match.arrayWith([
      { 'Fn::Join': ['', Match.arrayWith([Match.stringLikeRegexp('AmazonEC2ContainerRegistryReadOnly')])] },
      { 'Fn::ImportValue': Match.anyValue() }
    ])
  });
});

test('la IP elástica queda asociada a la instancia', () => {
  template.hasResourceProperties('AWS::EC2::EIP', { InstanceId: { Ref: Match.stringLikeRegexp('^Instance') } });
});
