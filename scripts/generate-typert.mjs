/**
 * dsh-typert-generator assumes the official monorepo's packages/* layout.
 * This external plugin builds an ephemeral one-package workspace, runs the
 * official analyzer/emitter there, then publishes only its generated files.
 */
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { WorkspaceAnalyzer, WorkspaceTypertGenerator } from '@deepseek-ai/dsh-typert-generator'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const temp = mkdtempSync(path.join(tmpdir(), 'dsh-wechat-typert-'))
const packageRoot = path.join(temp, 'packages', 'dsh-wechat-remote')
const protocolRoot = path.join(temp, 'packages', 'dsh-typert-protocol')

try {
  mkdirSync(path.join(packageRoot, 'src'), { recursive: true })
  mkdirSync(path.join(packageRoot, 'lib'), { recursive: true })
  mkdirSync(path.join(protocolRoot, 'src'), { recursive: true })
  copyFileSync(path.join(root, 'package.json'), path.join(packageRoot, 'package.json'))
  const hostSources = [
    'index.ts',
    'node-voice.ts',
    'dsh-timeline-reports.ts',
    'human-tools/availability.ts',
    'group-assistants-component.ts',
    'resource-library-component.ts',
    'private-resources/contract.ts',
    'private-resources/assistant-provider.ts',
    'private-resources/protocol.ts',
    'private-resources/source.ts',
    'private-resources/controller.ts',
    'private-resources/service.ts',
    'private-resources/library.ts',
    'private-resources/storage.ts',
    'private-resources/native.ts',
    'private-resources/chat-composition.ts',
    'private-resources/chat-compaction.ts',
    'private-resources/chat-memory.ts',
    'history-import/continuation.ts',
    'history-import/summary-route.ts',
    'history-import/chat-session.ts',
    'private-resources/bundled.ts',
    'private-resources/bundled/chat-mode.json',
    'feature-access.ts',
    'clawbot-component.ts',
    'clawbot/service.ts',
    'clawbot/contracts.ts',
    'clawbot/runtime.ts',
    'clawbot/reply-text.ts',
    'clawbot/storage.ts',
    'clawbot/ilink.ts',
    'clawbot/ilink-types.ts',
    'clawbot/ilink-media.ts',
    'clawbot/dsh-host.ts',
    'collaboration.ts',
    'gate-runtime.ts',
    'conversation-display.ts',
    'pairing-management.ts',
    'pairing-http.ts',
    'connection-diagnostics.ts',
    'connection-diagnostic-contract.ts',
    'pairing-diagnostic-observer.ts',
    'task-notifications.ts',
    'update-policy.ts',
    'update-download.ts',
    'update-worker.ts',
    'update-session-verification.ts',
    'update-service.ts',
    'update-legacy-handoff.ts',
    'update-legacy-recovery.ts',
    'native-update-service.ts',
    'native-update-tools.ts',
    'plugin-version.ts',
    'install-runtime.ts',
    'install-profile.ts',
    'install-archive.ts',
    'install-lifecycle.ts',
    'install-capabilities.ts',
    'install-control.ts',
    'directory-service.ts',
    'directory-worker.ts',
    'host-platform.ts',
    'host-info-service.ts',
    'account-balance.ts',
    'other-endpoint-info.ts',
    'history-service.ts',
    'scheduled-tasks/protocol.ts',
    'plugin-manager/protocol.ts',
    'plugin-manager/schema.ts',
    'plugin-manager/catalog.ts',
    'plugin-manager/presentation.ts',
    'plugin-manager/native.ts',
    'plugin-manager/service.ts',
    'scheduled-tasks/native.ts',
    'scheduled-tasks/modern.ts',
    'scheduled-tasks/editor.ts',
    'scheduled-tasks/editor-native.ts',
    'scheduled-tasks/record-native.ts',
    'scheduled-tasks/service.ts',
    'history-records.ts',
    'history-record-presentation.ts',
    'tool-record-presentation.ts',
    'tool-result-compat.ts',
    'human-tools/protocol.ts',
    'human-tools/capacity.ts',
    'human-tools/form.ts',
    'human-tools/card-cover.ts',
    'human-tools/card-cover-assets.ts',
    'human-tools/card-cover-tools.ts',
    'human-tools/card-cover-upload.ts',
    'human-tools/card-cover-renderer.ts',
    'human-tools/form-v2.ts',
    'human-workflow/member-form-schema.ts',
    'human-tools/core.ts',
    'human-tools/receipt-recovery.ts',
    'human-tools/store.ts',
    'human-tools/dsh.ts',
    'human-tools/service.ts',
    'human-tools/scoped-capabilities.ts',
    'assistant-presets/definition.ts',
    'assistant-presets/interaction-guidance.ts',
    'assistant-presets/catalog.ts',
    'assistant-presets/builtins.ts',
    'assistant-presets/builtin-definitions-v1.ts',
    'assistant-presets/builtin-component.ts',
    'assistant-presets/builtin-teacher.ts',
    'assistant-presets/builtin-project.ts',
    'assistant-presets/builtin-customizer.ts',
    'assistant-presets/designer.ts',
    'assistant-presets/registry.ts',
    'assistant-presets/types.ts',
    'assistant-presets/native-adapter.ts',
    'assistant-presets/native-installation.ts',
    'assistant-presets/native-preset.ts',
    'assistant-presets/business.ts',
    'assistant-presets/tools.ts',
    'assistant-presets/validation.ts',
    'assistant-presets/session-intents.ts',
    'human-workflow/data.ts',
    'human-workflow/capabilities.ts',
    'human-workflow/capability-contracts.ts',
    'human-workflow/capability-index.ts',
    'human-workflow/persistence.ts',
    'human-workflow/archive-store.ts',
    'human-workflow/mode-package.ts',
    'human-workflow/workflow-records.ts',
    'human-workflow/workspace-authority.ts',
    'human-workflow/workspace-directory.ts',
    'human-workflow/workspace-source.ts',
    'human-workflow/workspace-tools.ts',
    'human-workflow/inline-preview.ts',
    'human-workflow/dsh-tools.ts',
    'human-workflow/dsh-skill.ts',
    'human-workflow/transport.ts',
    'human-workflow/replica.ts',
    'human-workflow/query-tools.ts',
    'human-workflow/submission-crypto.ts',
    'human-workflow/submission-file-contract.ts',
    'human-workflow/submission-file.ts',
    'human-workflow/submission-file-tools.ts',
    'human-workflow/recipient-facts.ts',
    'human-workflow/receiver-keyring.ts',
    'human-workflow/receiver-download.ts',
    'human-workflow/receiver.ts',
    'human-workflow/lifecycle.ts',
    'human-workflow/private-input-native.ts',
    'human-workflow/lifecycle-tools.ts',
    'human-workflow/automation-types.ts',
    'human-workflow/automation-engine.ts',
    'human-workflow/automation-native.ts',
    'human-workflow/automation-tools.ts',
    'human-workflow/automation-proposal-tools.ts',
    'history-turn-evidence.ts',
    'history-read-budget.ts',
    'history-archive.ts',
    'history-snapshot-cache.ts',
    'attachment-service.ts',
    'attachment-native.ts',
    'human-workflow/session-read-native.ts',
    'human-workflow/automation-tools-native.ts',
    'agent-resources.ts',
    'resource-folders.ts',
    'dsh-session-export.ts',
    'agent-inputs.ts',
    'history-import/service.ts',
    'history-import/controller.ts',
    'history-import/errors.ts',
    'history-import/limits.ts',
    'history-import/receipts.ts',
    'history-import/native.ts',
    'history-import/search.ts',
    'history-import/source.ts',
    'history-import/source-v3.ts',
    'history-import/zip-reader.ts',
    'history-import/staging.ts',
    'history-import/source-zip.ts',
    'history-import/share.ts',
    'history-import/parse.ts',
    'turn-activity.ts',
    'assistant-stream-compat.ts',
    'public-relay-agent.ts',
    'public-relay-gateway.ts',
    'public-object-client.ts',
    'object-transfer-budget.ts',
    'agent-http-proof.ts',
    'object-crypto.ts',
    'e2ee-session.ts',
    'dsh-tunnel-agent.ts',
    'tunnel-send-queue.ts',
    'agent-metadata.ts',
    'gate-ports.ts',
    'gate-state.ts',
    'dsh-runtime.ts',
    'dsh-host-contract.ts',
    'dsh-workspace-directory.ts',
    'dsh-mobile-session-actions.ts',
    'dsh-host-context.ts',
    'dsh-native-peer.ts',
    'dsh-subagent-projection.ts',
    'typert-schema-compat.ts',
    'typert-input-bounds.ts',
    'remote-input-limits.ts',
    'dsh-protocol-compat.ts',
    'legacy-model-identity.ts',
    'dsh-session-address.ts',
    'session-presentation.ts',
    'turn-presentation.ts',
    'dsh-realtime-compat.ts',
    'dsh-compatibility-api.ts',
    'secure-file.ts',
    'node-storage.ts',
    'secure-lan.ts',
  ]
  for (const file of hostSources) {
    mkdirSync(path.dirname(path.join(packageRoot, 'src', file)), { recursive: true })
    copyFileSync(path.join(root, 'src', file), path.join(packageRoot, 'src', file))
  }
  for (const file of [
    'directory-service.d.ts',
    'host-info-service.d.ts',
    'account-balance.d.ts',
    'history-service.d.ts',
    'attachment-service.d.ts',
    'agent-resources.d.ts',
    'agent-inputs.d.ts',
    'human-tools/service.d.ts',
    'human-tools/protocol.d.ts',
  ]) {
    mkdirSync(path.dirname(path.join(packageRoot, 'lib', file)), { recursive: true })
    copyFileSync(path.join(root, 'lib', file), path.join(packageRoot, 'lib', file))
  }
  const protocolPackage = path.join(root, 'node_modules', '@deepseek-ai', 'dsh-typert-protocol')
  copyFileSync(
    path.join(protocolPackage, 'lib', 'types', 'index.d.ts'),
    path.join(protocolRoot, 'src', 'index.ts'),
  )
  copyFileSync(
    path.join(protocolPackage, 'lib', 'types', 'types.d.ts'),
    path.join(protocolRoot, 'src', 'types.ts'),
  )
  writeFileSync(path.join(protocolRoot, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-typert-protocol',
    version: '0.1.1-rc.1',
    type: 'module',
    exports: {
      '.': { types: './lib/index.d.ts', default: './lib/index.js' },
      './types': { types: './lib/types/types.d.ts', default: './lib/types/types.js' },
    },
  }, null, 2))
  writeFileSync(path.join(protocolRoot, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      strict: true,
      skipLibCheck: true,
      composite: true,
    },
    include: ['src/index.ts', 'src/types.ts'],
  }, null, 2))
  writeFileSync(path.join(packageRoot, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      strict: true,
      skipLibCheck: true,
      composite: true,
      types: ['node'],
      resolveJsonModule: true,
      baseUrl: '.',
      paths: {
        '@deepseek-ai/dsh-typert-protocol': ['../dsh-typert-protocol/src/index.ts'],
        '@deepseek-ai/dsh-typert-protocol/types': ['../dsh-typert-protocol/src/types.ts'],
      },
    },
    include: hostSources.map(file => `src/${file}`),
  }, null, 2))
  writeFileSync(path.join(temp, 'tsconfig.host.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      baseUrl: '.',
      paths: {
        '@deepseek-ai/dsh-typert-protocol': ['./packages/dsh-typert-protocol/src/index.ts'],
        '@deepseek-ai/dsh-typert-protocol/types': ['./packages/dsh-typert-protocol/src/types.ts'],
      },
    },
    files: [],
    references: [
      { path: './packages/dsh-typert-protocol/tsconfig.json' },
      { path: './packages/dsh-wechat-remote/tsconfig.json' },
    ],
  }, null, 2))
  symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'junction')

  let artifacts
  try {
    artifacts = new WorkspaceTypertGenerator(temp).generate([manifest.name], ['host'])
  } catch (error) {
    const model = new WorkspaceAnalyzer({
      root: temp,
      packages: [manifest.name],
      faces: ['host'],
    }).analyze()
    const surface = model.faces.flatMap((face) => face.packages.map((pkg) => ({
      face: face.face,
      package: pkg.name,
      services: pkg.services.map((service) => service.name),
      invocations: pkg.invocations.map((invocation) => `${invocation.namespace}/${invocation.exportName}`),
    })))
    throw new Error(`Typert generation failed; analyzed surface=${JSON.stringify(surface)}`, { cause: error })
  }
  const host = artifacts.find((artifact) => artifact.package === manifest.name && artifact.face === 'host')
  if (!host) throw new Error('wechat directory Host artifact was not generated')
  if (!host.remote) throw new Error('wechat directory Remote projection was not generated')

  // Build-owned compatibility footer: regenerate on every bundle, never patch
  // a checked-in generated manifest or evaluate schemas at import time.
  writeFileSync(path.join(root, 'lib', 'typert.host.js'), host.js
    + "\nimport { attachInputSizeBounds } from './typert-input-bounds.js'\nattachInputSizeBounds(TYPERT)\n"
    + "\nimport { attachLegacySchemaAccess } from './typert-schema-compat.js'\nattachLegacySchemaAccess(TYPERT)\n")
  writeFileSync(path.join(root, 'lib', 'typert.host.d.ts'), host.dts)
  writeFileSync(path.join(root, 'lib', 'typert.remote-client.js'), host.remote.js)
  writeFileSync(path.join(root, 'lib', 'typert.remote-client.d.ts'), host.remote.dts)
  writeFileSync(path.join(root, 'lib', 'typert.remote-client.d.ts.map'), host.remote.dtsMap)
} finally {
  rmSync(temp, { recursive: true, force: true })
}
