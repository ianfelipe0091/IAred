// GET /api/downloads: instaladores do KIRA Agent na release mais nova (versão, nomes, tamanhos).
import { latestRelease } from "../_lib/releases.js";

export const onRequestGet = ({ request, waitUntil }) => latestRelease(request, waitUntil);
