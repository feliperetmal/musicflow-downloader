@echo off
chcp 65001 >nul
title MusicFlow Downloader — Desativar Acesso Externo
echo Encerrando tunel publico temporario (cloudflared)...
taskkill /F /IM cloudflared.exe >nul 2>nul
echo Acesso externo desativado com sucesso! (O acesso local no PC em http://localhost:3000 continua normal.)
timeout /t 3 >nul
