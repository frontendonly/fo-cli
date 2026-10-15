const test = require('node:test');
const assert = require('node:assert');
const { S3Direct, xmlValues } = require('../core/s3-direct');

test('signs exactly like the AWS SigV4 documentation example (GET bucket, virtual-hosted)', () => {
    const s3 = new S3Direct({ endpoint: 'https://s3.amazonaws.com', region: 'us-east-1', key: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', bucket: 'examplebucket' });
    const { url, headers } = s3.sign('GET', '', { 'max-keys': '2', prefix: 'J' }, { 'x-amz-content-sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' }, new Date('2013-05-24T00:00:00Z'));
    assert.strictEqual(url, 'https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J');
    assert.match(headers.Authorization, /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/);
});

test('a bucket endpoint and a region endpoint address the same object', () => {
    const make = (endpoint, pathStyle) => new S3Direct({ endpoint, region: 'region1', key: 'k', secret: 's', bucket: 'my-bucket', pathStyle }).sign('PUT', 'a b/c.js').url;
    const expected = 'https://my-bucket.region1.storage.example.com/a%20b/c.js';
    assert.strictEqual(make('https://my-bucket.region1.storage.example.com'), expected);
    assert.strictEqual(make('https://region1.storage.example.com'), expected);
    assert.strictEqual(make('https://region1.storage.example.com', true), 'https://region1.storage.example.com/my-bucket/a%20b/c.js');
});

test('missing credentials, region or bucket fail early', () => {
    assert.throws(() => new S3Direct({ region: 'r', bucket: 'b' }), /S3_BUCKET_KEY/);
    assert.throws(() => new S3Direct({ key: 'k', secret: 's', bucket: 'b' }), /REGION/);
    assert.throws(() => new S3Direct({ key: 'k', secret: 's', region: 'r' }), /bucket/);
});

test('XML values decode named and numeric entities (MinIO quotes ETags as &#34;)', () => {
    assert.deepStrictEqual(xmlValues('<ETag>&#34;abc&#34;</ETag><ETag>&quot;d&quot;</ETag>', 'ETag'), ['"abc"', '"d"']);
    assert.deepStrictEqual(xmlValues('<Key>a&amp;b &#x41;</Key>', 'Key'), ['a&b A']);
});
