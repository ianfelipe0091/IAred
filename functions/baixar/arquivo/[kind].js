// GET /baixar/arquivo/:kind → o instalador do KIRA Agent, entregue pelo próprio site do KIRA
// (o navegador baixa direto, sem abrir o GitHub). kind: windows, mac, linuxDebAmd64,
// linuxAppImageAmd64, linuxDebArm64 ou linuxAppImageArm64. O app usa a mesma rota para se atualizar.
import { KIND_NAMES, latestRelease } from "../../_lib/releases.js";

const TYPES = { exe: "application/vnd.microsoft.portable-executable", dmg: "application/x-apple-diskimage", deb: "application/vnd.debian.binary-package", AppImage: "application/octet-stream" };

export async function onRequestGet({ request, params, waitUntil }) {
  const kind = String(params.kind || "");
  if (!KIND_NAMES.includes(kind)) return new Response("Instalador desconhecido.", { status: 404 });
  const list = await (await latestRelease(request, waitUntil)).json();
  const file = list.files?.[kind];
  if (!file) {
    return new Response("Este instalador ainda não está disponível. Tente de novo em alguns minutos.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  // Repassa o arquivo em streaming (nada fica na memória). Se o GitHub falhar, redireciona para ele.
  let upstream;
  try {
    upstream = await fetch(file.url, { headers: { "user-agent": "kira-downloads", accept: "application/octet-stream" }, redirect: "follow" });
  } catch {
    upstream = null;
  }
  if (!upstream?.ok || !upstream.body) return Response.redirect(file.url, 302);
  const ext = file.name.split(".").pop();
  const headers = {
    "content-type": TYPES[ext] || "application/octet-stream",
    "content-disposition": `attachment; filename="${file.name}"`,
    "cache-control": "no-store",
    "x-kira-version": file.version,
  };
  const length = upstream.headers.get("content-length");
  if (length) headers["content-length"] = length;
  return new Response(upstream.body, { status: 200, headers });
}

