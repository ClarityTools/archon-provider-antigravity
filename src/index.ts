#!/usr/bin/env bun
import { serveProvider } from '@archon/provider-contract/plugin';
import { ANTIGRAVITY_DESCRIPTOR } from './descriptor';
import { AntigravityProvider } from './provider';

await serveProvider({
  descriptor: ANTIGRAVITY_DESCRIPTOR,
  create: log => new AntigravityProvider({ log }),
});
