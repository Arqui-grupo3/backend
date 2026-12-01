#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { BaseStack } from '../lib/base-stack';
import { SagaStack } from '../lib/saga-stack';
import { FrontendStack } from '../lib/frontend-stack';
import { BackendStack } from '../lib/backend-stack';
import { ApiStack } from '../lib/api-stack';

const app = new App();
const env = { account: '088674918891', region: 'us-east-2' };
const tags = { proyecto: 'energyshark', grupo: 'arqui-grupo3' };

const base = new BaseStack(app, 'EnergyShark-Base', { env, tags });
const saga = new SagaStack(app, 'EnergyShark-Saga', { env, tags, base });
new FrontendStack(app, 'EnergyShark-Frontend', { env, tags });
new BackendStack(app, 'EnergyShark-Backend', { env, tags, saga });
new ApiStack(app, 'EnergyShark-Api', { env, tags });
