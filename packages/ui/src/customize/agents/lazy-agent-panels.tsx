'use client';

import { lazyClient } from '../../lib/lazy-client';

export const AgentInstructions = lazyClient(() => import('./agent-instructions').then((m) => m.AgentInstructions));
export const ExtensionsPage = lazyClient(() => import('../skills/skills-page').then((m) => m.ExtensionsPage));
export const SkillsPage = lazyClient(() => import('../skills/skills-page').then((m) => m.SkillsPage));
export const ToolsPage = lazyClient(() => import('../skills/skills-page').then((m) => m.ToolsPage));
export const SecretsPage = lazyClient(() => import('../secrets/secrets-page').then((m) => m.SecretsPage));
export const TriggersPage = lazyClient(() => import('../triggers/triggers-page').then((m) => m.TriggersPage));
export const AgentConnections = lazyClient(() => import('../access/agent-connections').then((m) => m.AgentConnections));
