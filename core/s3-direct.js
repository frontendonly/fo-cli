const fs = require('fs');
const crypto = require('crypto');
const axios = require('axios');

// Minimal S3-compatible client (AWS SigV4, header-signed) for deploying straight to a bucket with local credentials:
// PUT object, ListObjectsV2, DELETE object. Bodies are streamed as UNSIGNED-PAYLOAD.
const UNSIGNED = 'UNSIGNED-PAYLOAD';
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
// RFC 3986 unreserved characters stay as they are; '/' is kept only inside object keys
const encode = (str, keepSlash) => encodeURIComponent(str)
    .replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(keepSlash ? /%2F/g : /$^/, '/');
// named and numeric entities (&quot; and &#34; both occur, e.g. MinIO quotes ETags as &#34;...&#34;)
const decodeXml = text => text
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const xmlValues = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map(m => decodeXml(m[1]));

class S3Direct {
    constructor({ endpoint, region, key, secret, bucket, pathStyle }) {
        if (!key || !secret) throw new Error('S3_BUCKET_KEY and S3_BUCKET_SECRET are required');
        if (!region) throw new Error('S3_BUCKET_REGION is required');
        if (!bucket) throw new Error('A bucket is required (--bucket or S3_BUCKET_NAME)');
        const base = new URL(endpoint || `https://s3.${region}.amazonaws.com`);
        // a bucket's own endpoint (e.g. DO's "origin endpoint" https://<bucket>.<region>.digitaloceanspaces.com) - keep
        // the region host so the bucket isn't prepended twice
        const baseHost = base.host.startsWith(`${bucket}.`) ? base.host.slice(bucket.length + 1) : base.host;
        Object.assign(this, { region, key, secret, bucket, pathStyle: !!pathStyle, protocol: base.protocol, baseHost });
    }

    target(objectKey = '') {
        const keyPath = objectKey ? '/' + encode(objectKey, true) : '/';
        return this.pathStyle
            ? { host: this.baseHost, path: `/${encode(this.bucket)}${objectKey ? keyPath : '/'}` }
            : { host: `${this.bucket}.${this.baseHost}`, path: keyPath };
    }

    // returns { url, headers } with Authorization for method/key/query; extra x-amz-* headers are signed too
    sign(method, objectKey, query = {}, headers = {}, now = new Date()) {
        const { host, path } = this.target(objectKey);
        const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
        const day = amzDate.slice(0, 8);
        const all = Object.assign({}, headers, { host, 'x-amz-date': amzDate, 'x-amz-content-sha256': headers['x-amz-content-sha256'] || UNSIGNED });
        const signed = Object.keys(all).map(h => h.toLowerCase()).filter(h => h === 'host' || h.startsWith('x-amz-')).sort();
        const lower = Object.fromEntries(Object.entries(all).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
        const canonicalQuery = Object.keys(query).sort().map(k => `${encode(k)}=${encode(String(query[k]))}`).join('&');
        const canonical = [method, path, canonicalQuery, signed.map(h => `${h}:${lower[h]}\n`).join(''), signed.join(';'), lower['x-amz-content-sha256']].join('\n');
        const scope = `${day}/${this.region}/s3/aws4_request`;
        const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
        const signingKey = ['s3', 'aws4_request'].reduce((k, part) => hmac(k, part), hmac(hmac('AWS4' + this.secret, day), this.region));
        const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');
        delete all.host;
        all.Authorization = `AWS4-HMAC-SHA256 Credential=${this.key}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}`;
        return { url: `${this.protocol}//${host}${path}${canonicalQuery ? '?' + canonicalQuery : ''}`, headers: all };
    }

    async send(method, objectKey, { query, headers, data } = {}) {
        const { url, headers: signedHeaders } = this.sign(method, objectKey, query, headers);
        const res = await axios({ method, url, headers: signedHeaders, data, maxBodyLength: Infinity, responseType: 'text', validateStatus: () => true, transformResponse: r => r });
        if (res.status >= 300) {
            const code = xmlValues(String(res.data || ''), 'Code')[0];
            throw new Error(`${method} ${objectKey || this.bucket}: HTTP ${res.status}${code ? ` ${code}` : ''}`);
        }
        return res;
    }

    // body: a Buffer, or a file path streamed from disk; headers: Content-Type, Cache-Control, Content-Encoding...
    put(objectKey, { body, filePath, size, headers = {}, acl } = {}) {
        const all = Object.assign({}, headers, { 'Content-Length': size !== undefined ? size : (body ? body.length : fs.statSync(filePath).size) });
        if (acl) all['x-amz-acl'] = acl;
        return this.send('PUT', objectKey, { headers: all, data: body || fs.createReadStream(filePath) });
    }

    async list(prefix = '') {
        const objects = [];
        let token = null;
        do {
            const query = { 'list-type': '2', prefix };
            if (token) query['continuation-token'] = token;
            const xml = String((await this.send('GET', '', { query })).data || '');
            const keys = xmlValues(xml, 'Key');
            const sizes = xmlValues(xml, 'Size');
            const etags = xmlValues(xml, 'ETag');
            keys.forEach((key, i) => objects.push({ key, size: parseInt(sizes[i]) || 0, etag: (etags[i] || '').replace(/"/g, '').toLowerCase() }));
            token = xmlValues(xml, 'IsTruncated')[0] === 'true' ? xmlValues(xml, 'NextContinuationToken')[0] : null;
        } while (token);
        return objects;
    }

    delete(objectKey) {
        return this.send('DELETE', objectKey);
    }
}

// DigitalOcean CDN purge with a local API token: the endpoint is found by its custom domain or CDN hostname
async function purgeDoCdn(token, host, paths, apiBase = 'https://api.digitalocean.com') {
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const list = await axios.get(`${apiBase}/v2/cdn/endpoints?per_page=200`, { headers });
    const endpoint = (list.data.endpoints || []).find(e => [e.custom_domain, e.endpoint].includes(host));
    if (!endpoint) return null;
    await axios.delete(`${apiBase}/v2/cdn/endpoints/${encodeURIComponent(endpoint.id)}/cache`, { headers, data: { files: paths } });
    return endpoint.id;
}

module.exports = { S3Direct, purgeDoCdn, xmlValues };
