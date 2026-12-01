import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { FrontendStack } from '../lib/frontend-stack';

const certificateArn = 'arn:aws:acm:us-east-1:088674918891:certificate/8927c9a0-dc64-452b-b132-dc4464b1fa65';
const app = new App({ context: { frontendDomain: 'app.fasantamaria.me', frontendCertificateArn: certificateArn } });
const template = Template.fromStack(new FrontendStack(app, 'Test'));

test('el bucket es privado y sobrevive a un destroy', () => {
  template.hasResourceProperties('AWS::S3::Bucket', {
    PublicAccessBlockConfiguration: {
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true
    }
  });
  template.allResources('AWS::S3::Bucket', { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' });
});

test('la distribución usa el dominio, el certificado de us-east-1 y index.html', () => {
  template.hasResourceProperties('AWS::CloudFront::Distribution', {
    DistributionConfig: Match.objectLike({
      Aliases: ['app.fasantamaria.me'],
      DefaultRootObject: 'index.html',
      ViewerCertificate: Match.objectLike({ AcmCertificateArn: certificateArn }),
      DefaultCacheBehavior: Match.objectLike({ ViewerProtocolPolicy: 'redirect-to-https' })
    })
  });
});

test('accede al bucket con origin access control', () => {
  template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
});
