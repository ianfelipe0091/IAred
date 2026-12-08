// Instaladores do KIRA Agent: links dos instaladores do KIRA Agent na release mais nova do GitHub.
// Cada arquivo vem da release mais nova que o tem (enquanto uma release nova ainda está sendo
// montada, os arquivos que faltam continuam vindo da anterior). Resposta em cache por 5 minutos.

const REPO = "ianfelipe0091/IAred";
const TTL = 300;

// Tipo de instalador → como reconhecer o arquivo pelo nome.
const KINDS = {
  windows: /-win-x64\.exe$/i,
  mac: /-mac-universal\.dmg$/i,
  linuxDebAmd64: /-linux-amd64\.deb$/i,
  linuxAppImageAmd64: /-linux-x86_64\.AppImage$/i,
  linuxDebArm64: /-linux-arm64\.deb$/i,
  linuxAppImageArm64: /-linux-arm64\.AppImage$/i,
};

async function fromGitHub() {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=20`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "kira-downloads" },
  });
  if (!res.ok) throw new Error(`GitHub respondeu ${res.status}`);
  const releases = (await res.json()).filter((r) => !r.draft && !r.prerelease && /^agent-v/.test(r.tag_name));
  const files = {};
  for (const r of releases) {
    for (const a of r.assets || []) {
      if (a.state && a.state !== "uploaded") continue;
      for (const [kind, re] of Object.entries(KINDS)) {
        if (!files[kind] && re.test(a.name)) {
          files[kind] = { name: a.name, url: a.browser_download_url, size: a.size, digest: a.digest || null, version: r.tag_name.replace(/^agent-v/, "") };
        }
      }
    }
  }
  const versions = Object.values(files).map((f) => f.version);
  const latest = releases.find((r) => versions.includes(r.tag_name.replace(/^agent-v/, "")));
  return {
    version: latest ? latest.tag_name.replace(/^agent-v/, "") : null,
    publishedAt: latest?.published_at || null,
    releaseUrl: latest?.html_url || `https://github.com/${REPO}/releases`,
    files,
  };
}

// Lista dos instaladores, com cache de 5 minutos. Devolve { status, body }.
export async function latestRelease(request, waitUntil) {
  const cache = caches.default;
  const key = new Request(new URL("/api/downloads?v=1", request.url).toString());
  const hit = await cache.match(key);
  if (hit) return hit;
  let body;
  let status = 200;
  try {
    body = await fromGitHub();
  } catch (err) {
    body = { error: "Não foi possível consultar as versões agora.", releaseUrl: `https://github.com/${REPO}/releases`, files: {} };
    status = 502;
  }
  const res = new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": `public, max-age=${status === 200 ? TTL : 30}` },
  });
  if (status === 200) waitUntil(cache.put(key, res.clone()));
  return res;
}

export const KIND_NAMES = Object.keys(KINDS);
