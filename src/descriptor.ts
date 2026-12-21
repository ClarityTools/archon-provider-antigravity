import { z } from 'zod';
import {
  EFFORT_LADDER,
  normalizedConfigString,
  snapshotConfigSchema,
  type EffortRung,
} from '@archon/provider-contract';
import {
  PROVIDER_PLUGIN_PROTOCOL,
  providerPluginDescriptorSchema,
  type ProviderPluginDescriptor,
} from '@archon/provider-contract/plugin/wire';
import { ANTIGRAVITY_CAPABILITIES, ANTIGRAVITY_SKILL_DISCOVERY } from './capabilities';

export const PLUGIN_VERSION = '0.3.0';
export const PROVIDER_ID = 'antigravity';

export const permissionModeSchema = z.enum(['bypass', 'deny_unapproved']);
export type PermissionMode = z.infer<typeof permissionModeSchema>;

const portableConfigShape = {
  model: normalizedConfigString(z.string().min(1), 'trim').optional(),
  effort: z.enum(EFFORT_LADDER).optional(),
  sandbox: z.boolean().optional(),
  permissionMode: permissionModeSchema.optional(),
};

const installOnlyConfigShape = {
  binaryPath: normalizedConfigString(z.string().min(1), 'trim').optional(),
  extraArgs: z.array(z.string()).optional(),
};

export const antigravityRunConfigSchema = z.object(portableConfigShape);
export const antigravityInstallConfigSchema = z.object({
  ...portableConfigShape,
  ...installOnlyConfigShape,
});
export const antigravitySnapshotConfigSchema = snapshotConfigSchema(
  portableConfigShape,
  installOnlyConfigShape
);

export type AntigravityRunConfig = z.infer<typeof antigravityRunConfigSchema>;
export type AntigravityInstallConfig = z.infer<typeof antigravityInstallConfigSchema>;

function toWireJsonSchema(schema: z.ZodType): Record<string, z.infer<ReturnType<typeof z.json>>> {
  return z.toJSONSchema(schema, { io: 'input' }) as Record<string, z.infer<ReturnType<typeof z.json>>>;
}

export const ANTIGRAVITY_DESCRIPTOR: ProviderPluginDescriptor = providerPluginDescriptorSchema.parse({
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: PROVIDER_ID,
  displayName: 'Google Antigravity (Gemini)',
  version: PLUGIN_VERSION,
  capabilities: ANTIGRAVITY_CAPABILITIES,
  credentials: {
    kind: 'static',
    specs: [
      {
        vendor: 'google',
        displayName: 'Google Gemini',
        kinds: ['subscription', 'api_key'],
        // The install env name `agy` reads; Archon's readiness check looks for exactly these names.
        envVars: ['GEMINI_API_KEY'],
      },
    ],
  },
  configSchema: toWireJsonSchema(antigravityInstallConfigSchema),
  config: {
    install: toWireJsonSchema(antigravityInstallConfigSchema),
    run: toWireJsonSchema(antigravityRunConfigSchema),
    snapshot: toWireJsonSchema(antigravitySnapshotConfigSchema),
    stripUnknownKeys: true,
  },
  skillDiscovery: ANTIGRAVITY_SKILL_DISCOVERY,
});

export interface EffectiveAntigravityConfig {
  model?: string;
  effort?: EffortRung;
  sandbox: boolean;
  permissionMode: PermissionMode;
  binaryPath?: string;
  extraArgs: string[];
}

export function resolveAntigravityConfig(
  assistantConfig?: Record<string, unknown>,
  nodeConfig?: Record<string, unknown>,
  explicitModel?: string
): EffectiveAntigravityConfig {
  const installParsed = antigravityInstallConfigSchema.safeParse(assistantConfig ?? {});
  const install = installParsed.success ? installParsed.data : {};

  const nodeParsed = antigravityRunConfigSchema.safeParse(nodeConfig ?? {});
  const run = nodeParsed.success ? nodeParsed.data : {};

  const nodeSandbox =
    typeof nodeConfig?.sandbox === 'boolean'
      ? nodeConfig.sandbox
      : typeof run.sandbox === 'boolean'
        ? run.sandbox
        : undefined;

  const model = explicitModel?.trim() || run.model || install.model;
  const effort = run.effort ?? install.effort;

  return {
    model: model && model.length > 0 ? model : undefined,
    effort,
    sandbox: nodeSandbox ?? install.sandbox ?? false,
    permissionMode: run.permissionMode ?? install.permissionMode ?? 'bypass',
    binaryPath: install.binaryPath,
    extraArgs: install.extraArgs ?? [],
  };
}

/**
 * This plugin is scoped strictly to Gemini models (never IDE-allowlisted third-party models).
 */
export function isGeminiModelId(modelId: string): boolean {
  return /^gemini-/i.test(modelId.trim());
}
