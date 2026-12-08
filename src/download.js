// Página de download do KIRA Agent: detecta o sistema, busca a versão mais nova e monta os links.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const ICONS = {
  windows: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3 5.5 10.5 4.4v7.1H3V5.5Zm0 13 7.5 1.1v-7H3v5.9Zm8.4 1.2L21 21v-8.4h-9.6v7.1Zm0-15.4v7.2H21V3l-9.6 1.3Z"/></svg>',
  mac: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M16.4 12.6c0-2.3 1.9-3.4 2-3.5-1.1-1.6-2.8-1.8-3.4-1.8-1.4-.2-2.8.8-3.5.8-.7 0-1.8-.8-3-.8-1.5 0-3 .9-3.8 2.3-1.6 2.8-.4 7 1.2 9.3.8 1.1 1.7 2.4 2.9 2.3 1.2 0 1.6-.7 3-.7s1.8.7 3 .7c1.3 0 2.1-1.1 2.8-2.3.9-1.3 1.3-2.6 1.3-2.7 0 0-2.5-1-2.5-3.6ZM14.1 5.8c.6-.8 1.1-1.9 1-3-.9 0-2.1.6-2.7 1.4-.6.7-1.1 1.8-1 2.9 1 .1 2.1-.5 2.7-1.3Z"/></svg>',
  linux: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="m7 9 3 3-3 3M13 15h4"/></svg>',
  web: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>',
};
$$("[data-os-icon]").forEach((el) => (el.innerHTML = ICONS[el.dataset.osIcon]));

// Sistema de quem está visitando (só para sugerir o botão certo).
function detectOS() {
  const p = (navigator.userAgentData?.platform || navigator.platform || "").toLowerCase();
  const ua = navigator.userAgent.toLowerCase();
  if (/android|iphone|ipad|ipod/.test(ua)) return "mobile";
  if (p.includes("win") || ua.includes("windows")) return "windows";
  if (p.includes("mac") || ua.includes("mac os")) return "mac";
  if (p.includes("linux") || ua.includes("linux") || ua.includes("x11")) return "linux";
  return "";
}
const os = detectOS();
const linuxArm = os === "linux" && /aarch64|arm64|armv8/.test(`${navigator.userAgent} ${navigator.platform}`.toLowerCase());

const fmtSize = (b) => (b ? `${Math.round(b / 1048576)} MB` : "");
const OS_NAME = { windows: "Windows", mac: "macOS", linux: "Linux" };
const MAIN_KIND = { windows: "windows", mac: "mac", linux: linuxArm ? "linuxDebArm64" : "linuxDebAmd64" };

function showInstall(tab) {
  $$(".tabs [data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $$("[data-pane]").forEach((p) => (p.hidden = p.dataset.pane !== tab));
}
$(".tabs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-tab]");
  if (b) showInstall(b.dataset.tab);
});
if (OS_NAME[os]) {
  showInstall(os);
  $(`.card[data-os="${os}"]`)?.classList.add("yours");
}

$$("[data-copy]").forEach((b) =>
  b.addEventListener("click", async () => {
    await navigator.clipboard.writeText($(`#${b.dataset.copy}`).textContent).catch(() => {});
    b.textContent = "Copiado";
    setTimeout(() => (b.textContent = "Copiar"), 1400);
  }),
);

async function load() {
  let data;
  try {
    data = await (await fetch("/api/downloads")).json();
  } catch {
    data = { files: {} };
  }
  const files = data.files || {};
  if (data.version) {
    const date = data.publishedAt ? new Date(data.publishedAt).toLocaleDateString("pt-BR", { day: "numeric", month: "long", year: "numeric" }) : "";
    $("#version-line").textContent = `Versão ${data.version} disponível`;
    $("#release-line").textContent = `Versão ${data.version}${date ? ` · publicada em ${date}` : ""} · o download começa na hora`;
  } else {
    $("#release-line").textContent = "Escolha o instalador: o download começa na hora.";
  }
  // Os links já apontam para /baixar/arquivo/… (download direto pelo site do KIRA).
  // Aqui só entram o tamanho e o aviso dos que ainda não estão disponíveis.
  if (data.files) {
    for (const link of $$("[data-kind]")) {
      const f = files[link.dataset.kind];
      const meta = link.querySelector(".meta");
      if (f) {
        if (meta) meta.textContent = [meta.textContent.startsWith(".") ? meta.textContent : "", fmtSize(f.size)].filter(Boolean).join(" · ");
        link.title = f.name;
      } else {
        link.classList.add("off");
        link.setAttribute("aria-disabled", "true");
        link.setAttribute("tabindex", "-1");
        if (meta) meta.textContent = "em breve";
      }
    }
  }
  // Botão principal: o instalador do sistema de quem visita.
  const kind = MAIN_KIND[os];
  const f = kind && files[kind];
  if (f) {
    $("#main-download").href = `/baixar/arquivo/${kind}`;
    $("#main-download").setAttribute("download", "");
    $("#main-icon").innerHTML = ICONS[os];
    $("#main-label").textContent = `Baixar para ${OS_NAME[os]}${os === "linux" ? (linuxArm ? " ARM64" : " x86_64") : ""}`;
    const others = Object.keys(OS_NAME).filter((k) => k !== os).map((k) => OS_NAME[k]);
    $("#main-note").textContent = `${f.name} · ${fmtSize(f.size)} · também para ${others.join(" e ")}`;
  } else {
    $("#main-icon").innerHTML = ICONS.download;
    if (os === "mobile") $("#main-note").textContent = "O KIRA Agent é para computador. No celular, use o KIRA na web.";
  }
}
load();
