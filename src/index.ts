#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { Folders } from './folders.js';
import { createServer } from './server.js';

const folders = await Folders.open(process.argv.slice(2));
serveStdio(() => createServer(folders));
// The standard output carries the protocol: messages for people go to the error output.
console.error(`pourlepeuple-mcp: ready. Allowed folders: ${folders.list().join(', ') || 'none. Add folder paths after the command.'}`);
