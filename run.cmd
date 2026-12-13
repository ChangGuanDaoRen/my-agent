@echo off
rem 一次性任务入口：my-agent "任务"
rem 密钥由 kernel/main.mjs 在运行时从 vault 读，只进内核进程环境，不落盘。
node "%~dp0run.mjs" %*
