import { CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpUrlIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { Construct } from 'constructs';

export class ApiStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const domainName = new apigwv2.DomainName(this, 'DomainName', {
      domainName: this.node.getContext('apiDomain'),
      certificate: acm.Certificate.fromCertificateArn(this, 'Certificate', this.node.getContext('apiCertificateArn'))
    });

    const api = new apigwv2.HttpApi(this, 'HttpApi', {
      corsPreflight: {
        allowOrigins: [`https://${this.node.getContext('frontendDomain')}`],
        allowHeaders: ['authorization', 'content-type'],
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.PUT,
          apigwv2.CorsHttpMethod.PATCH,
          apigwv2.CorsHttpMethod.DELETE,
          apigwv2.CorsHttpMethod.OPTIONS
        ]
      },
      defaultDomainMapping: { domainName }
    });

    const authorizer = new HttpJwtAuthorizer('Auth0Authorizer', this.node.getContext('auth0Issuer'), {
      jwtAudience: [this.node.getContext('auth0Audience')]
    });

    api.addRoutes({
      path: '/{proxy+}',
      methods: [apigwv2.HttpMethod.ANY],
      integration: new HttpUrlIntegration('BackendIntegration', `${this.node.getContext('backendOrigin')}/{proxy}`),
      authorizer
    });

    new CfnOutput(this, 'RegionalDomainName', { value: domainName.regionalDomainName });
  }
}
