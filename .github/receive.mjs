import { createDecipheriv, createHash } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';

const file = 'MetroAtlas.exe';
const { GH_TOKEN, DELIVERY_KEY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env;
const payload = readFileSync('delivery.bin');
const decipher = createDecipheriv('aes-256-gcm', Buffer.from(DELIVERY_KEY, 'hex'), payload.subarray(0, 12));
decipher.setAuthTag(payload.subarray(12, 28));
const data = JSON.parse(Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]));
if (Math.abs(Date.now() - data.timestamp) > 30 * 60 * 1000) throw Error('Expired delivery');
const tag = data.test ? 'check-' + GITHUB_RUN_ID + '-' + GITHUB_RUN_ATTEMPT : data.tag;
const base = 'https://api.github.com/repos/Microslon3/MetroAtlas-Releases/releases';
const headers = { Authorization: 'Bearer ' + GH_TOKEN, Accept: 'application/vnd.github+json' };

async function api(path, method = 'GET', body) {
  const response = await fetch(base + path, {
    method, headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), redirect: 'error',
  });
  if (method === 'GET' && response.status === 404) return null;
  if (!response.ok) throw Error(method + ' release ' + path + ' failed: ' + response.status);
  if (response.status !== 204) return response.json();
}

function verify(release) {
  const asset = release.assets.find(a => a.name === file);
  if (!asset || asset.state !== 'uploaded' || asset.size !== data.size || asset.digest !== data.digest) {
    throw Error('Published file missing or different. Use a new version tag.');
  }
}

async function download() {
  // Never send the repository token to the temporary download host.
  if (!/^https:\/\/release-assets\.githubusercontent\.com\//.test(data.url)) throw Error('Unexpected host');
  const response = await fetch(data.url, { redirect: 'error' });
  if (!response.ok) throw Error('Download failed: ' + response.status);
  const hash = createHash('sha256');
  let size = 0;
  await pipeline(response.body, async function* (chunks) {
    for await (const chunk of chunks) {
      size += chunk.length;
      hash.update(chunk);
      yield chunk;
    }
  }, createWriteStream(file, { flags: 'wx' }));
  if (size !== data.size || 'sha256:' + hash.digest('hex') !== data.digest) throw Error('Integrity check failed');
  console.log('Verified download', size, data.digest);
}

async function publish() {
  const existing = await api('/tags/' + encodeURIComponent(tag));
  if (existing) {
    if (existing.draft) throw Error('Existing draft requires review');
    verify(existing);
    console.log('Identical file already published', tag);
    return;
  }
  await download();
  const draft = await api('', 'POST', {
    tag_name: tag, target_commitish: 'main', draft: true, prerelease: data.prerelease,
    name: data.title, body: data.body,
  });
  const path = '/' + draft.id;
  try {
    const upload = 'https://uploads.github.com/repos/Microslon3/MetroAtlas-Releases/releases'
      + path + '/assets?name=' + file;
    const result = await fetch(upload, {
      method: 'POST', redirect: 'error', body: createReadStream(file), duplex: 'half',
      headers: { ...headers, 'Content-Length': String(data.size), 'Content-Type': 'application/octet-stream' },
    });
    if (!result.ok) throw Error('Upload failed: ' + result.status);
    const staged = await api(path);
    verify(staged);
    if (staged.body !== data.body || staged.name !== data.title) throw Error('Release notes mismatch');
    console.log('Verified draft, release notes and SHA-256', data.tag, data.digest);
    if (!data.test) {
      const published = await api(path, 'PATCH', {
        draft: false, make_latest: data.latest && !data.prerelease ? 'true' : 'false',
      });
      if (published.draft) throw Error('Publication failed');
      verify(published);
      console.log('Published', published.html_url);
    }
  } finally {
    // Only remove the draft created by this run, never an existing release.
    if ((await api(path))?.draft) {
      await api(path, 'DELETE');
      console.log('Removed staging draft');
    }
  }
}

await publish();
