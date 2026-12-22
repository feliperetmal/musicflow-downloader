import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function findCloudflared() {
  const candidates = [
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
    'cloudflared',
  ];
  for (const c of candidates) {
    if (c === 'cloudflared' || fs.existsSync(c)) {
      return c;
    }
  }
  return null;
}

async function isLocalServerUp() {
  try {
    const res = await fetch('http://127.0.0.1:3000/api/health');
    return res.ok;
  } catch {
    return false;
  }
}

async function main() {
  const cloudflared = findCloudflared();
  if (!cloudflared) {
    console.error('[Tunel] cloudflared.exe não encontrado. Instale com: winget install Cloudflare.cloudflared');
    process.exit(1);
  }

  let serverProc = null;
  if (!(await isLocalServerUp())) {
    console.log('[Tunel] Servidor local não está rodando. Iniciando MusicFlow localmente...');
    serverProc = spawn(process.execPath, [path.join(rootDir, 'scripts', 'start-local.mjs')], {
      cwd: rootDir,
      stdio: 'inherit',
      env: { ...process.env, NO_BROWSER: '1' },
    });

    for (let i = 0; i < 40; i++) {
      if (await isLocalServerUp()) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  console.log('[Tunel] Abrindo túnel HTTPS temporário via Cloudflare (trycloudflare.com)...');
  const tunnel = spawn(
    cloudflared,
    ['tunnel', '--url', 'http://127.0.0.1:3000', '--no-autoupdate'],
    {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  let printedUrl = false;
  const handleChunk = (chunk) => {
    const text = chunk.toString('utf8');
    const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(text);
    if (match && !printedUrl) {
      printedUrl = true;
      const url = match[0];
      console.log('');
      console.log('===================================================================');
      console.log('  MUSICFLOW ACESSIVEL NO CELULAR (4G/5G / FORA DO WI-FI)');
      console.log('-------------------------------------------------------------------');
      console.log(`  LINK TEMPORARIO HTTPS: ${url}`);
      console.log('');
      console.log('  - Abra esse link direto no celular (iPhone Safari / Android Chrome)');
      console.log('  - YouTube, YouTube Music, Shorts, MP3, MP4, ZIP e Catbox funcionando!');
      console.log('  - Para DESATIVAR este link publico agora: feche esta janela ou execute Fechar-Acesso-Externo.bat');
      console.log('===================================================================');
      console.log('');
    }
  };

  tunnel.stdout.on('data', handleChunk);
  tunnel.stderr.on('data', handleChunk);

  tunnel.on('exit', (code) => {
    console.log(`[Tunel] Túnel encerrado (código ${code ?? 0}). Acesso externo desativado.`);
    if (serverProc) serverProc.kill('SIGTERM');
    process.exit(code ?? 0);
  });

  const shutdown = () => {
    tunnel.kill('SIGTERM');
    if (serverProc) serverProc.kill('SIGTERM');
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[Tunel] Erro:', err);
  process.exit(1);
});
