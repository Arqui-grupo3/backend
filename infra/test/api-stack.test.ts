import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { ApiStack } from '../lib/api-stack';

const certificateArn = 'arn:aws:acm:us-east-2:088674918891:certificate/9dfbd172-c7c6-4bb3-9fb9-70a84af8c607';
const app = new App({
  context: {
    frontendDomain: 'app.fasantamaria.me',
    apiDomain: 'api.fasantamaria.me',
    apiCertificateArn: certificateArn,
    backendOrigin: 'https://www.fasantamaria.me',
    auth0Issuer: 'https://dev-f2hu17bmssjnxozb.us.auth0.com/',
    auth0Audience: 'https://api.fasantamaria.me'
  }
});
const template = Template.fromStack(new ApiStack(app, 'Test'));

test('el authorizer JWT valida issuer y audience de Auth0', () => {
  template.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', {
    AuthorizerType: 'JWT',
    JwtConfiguration: {
      Issuer: 'https://dev-f2hu17bmssjnxozb.us.auth0.com/',
      Audience: ['https://api.fasantamaria.me']
    }
  });
});

test('la ruta ANY /{proxy+} exige JWT y apunta al backend', () => {
  template.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'ANY /{proxy+}', AuthorizationType: 'JWT' });
  template.hasResourceProperties('AWS::ApiGatewayV2::Integration', {
    IntegrationType: 'HTTP_PROXY',
    IntegrationUri: 'https://www.fasantamaria.me/{proxy}'
  });
});

test('el dominio usa el certificado de us-east-2', () => {
  template.hasResourceProperties('AWS::ApiGatewayV2::DomainName', {
    DomainName: 'api.fasantamaria.me',
    DomainNameConfigurations: [Match.objectLike({ CertificateArn: certificateArn })]
  });
  template.resourceCountIs('AWS::ApiGatewayV2::ApiMapping', 1);
});

test('CORS permite el origen del frontend', () => {
  template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
    CorsConfiguration: Match.objectLike({
      AllowOrigins: ['https://app.fasantamaria.me'],
      AllowHeaders: ['authorization', 'content-type'],
      AllowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
    })
  });
});
