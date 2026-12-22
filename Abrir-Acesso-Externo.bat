@echo off
chcp 65001 >nul
title MusicFlow Downloader — Acesso Externo 4G/5G (Temporario)
cd /d "%~dp0"

echo Iniciando acesso HTTPS temporario para celular (4G/5G fora do Wi-Fi)...
echo Mantenha esta janela aberta enquanto estiver usando no celular.
echo Para desativar o link publico a qualquer momento, feche esta janela ou abra Fechar-Acesso-Externo.bat.
echo.

node scripts/tunnel-remote.mjs

if errorlevel 1 (
  echo.
  echo [ERRO] Nao foi possivel manter o tunel aberto.
  pause
)
