#!/usr/bin/env node
'use strict';
const {execFile}=require('node:child_process');
const {call}=require('./account-manager.cjs');
call('account_manager_open').then(({url,desktop})=>{
  if(desktop) return;
  const command=process.platform==='darwin'?'open':process.platform==='win32'?'explorer':'xdg-open';
  execFile(command,[url],error=>{if(error){console.error('Could not open the browser. Run account-manager.cjs web to get the dashboard link.');process.exitCode=1;}});
}).catch(e=>{console.error(e.message);process.exitCode=1;});
