/**
 * OpenRator — app entry: M2 shell wiring. Boot → onboarding (M1) or themed
 * tab shell with the Home Pane; sync engine runs behind the scenes.
 */

import React, { useEffect, useRef, useState } from 'react';
import { StatusBar } from 'expo-status-bar';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { CredentialService, createSecureKeyValueStore } from './src/core/credentials';
import { clearAllData, migrate, setSetting } from './src/store/daos';
import { openDb, SqlDb } from './src/store/db';
import { SyncEngine } from './src/sync/sync-engine';
import { createConfiguredAdapters } from './src/providers/factory';
import { listDescriptors } from './src/providers/registry';
import OnboardingScreen from './src/ui/onboarding';
import Shell from './src/ui/shell';
import { ThemeProvider, useTheme } from './src/ui/theme';

type Stage = 'booting' | 'onboarding' | 'ready' | 'fatal';

interface Ctx {
  creds: CredentialService;
  db: SqlDb;
}

export default function App() {
  return (
    <ThemeProvider>
      <ErrorBoundary>
        <Inner />
      </ErrorBoundary>
    </ThemeProvider>
  );
}

/**
 * WS2-6: catches render-time throws anywhere in the tree and shows a themed,
 * recoverable fallback instead of a white screen. No error payload is logged.
 */
class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(): void {
    // Intentionally no payload logging (spec §10).
  }

  private reset = (): void => this.setState({ error: null });

  render(): React.ReactNode {
    if (this.state.error) {
      return <ErrorFallback error={this.state.error} onReload={this.reset} />;
    }
    return this.props.children;
  }
}

function ErrorFallback({ error, onReload }: { error: Error; onReload: () => void }) {
  const t = useTheme();
  return (
    <View style={[styles.center, { backgroundColor: t.bg }]}>
      <Text style={{ color: t.danger, fontSize: 16, fontWeight: '700', marginBottom: 8 }}>
        Something went wrong
      </Text>
      <Text style={{ color: t.subtext, fontSize: 13, textAlign: 'center', marginBottom: 16 }}>
        {error.message}
      </Text>
      <Pressable
        onPress={onReload}
        style={{ borderWidth: 1, borderColor: t.accent, borderRadius: 8, paddingHorizontal: 16, paddingVertical: 10 }}
        accessibilityRole="button"
      >
        <Text style={{ color: t.accent, fontWeight: '700' }}>Reload</Text>
      </Pressable>
    </View>
  );
}

function Inner() {
  const t = useTheme();
  const [ctx, setCtx] = useState<Ctx | null>(null);
  const [stage, setStage] = useState<Stage>('booting');
  const [engine, setEngine] = useState<SyncEngine | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // Track the live engine outside render state so a queued rebuild cannot stop
  // a stale one, and run rebuilds one at a time so a later pass cannot replace
  // an engine that is still running.
  const engineRef = useRef<SyncEngine | null>(null);
  const rebuildRef = useRef<Promise<void> | null>(null);

  const installEngine = (next: SyncEngine | null) => {
    engineRef.current = next;
    setEngine(next);
  };

  useEffect(() => {
    let cancel = false;
    (async () => {
      try {
        const store = await createSecureKeyValueStore();
        const creds = new CredentialService(store);
        // M7.4: one-time move from the v0.1 single-key namespace.
        await creds.migrateLegacy();
        const db = await openDb();
        await migrate(db);
        if (cancel) return;
        setCtx({ creds, db });
        const providers = await creds.providersWithKeys();
        if (providers.length > 0) {
          const eng = await makeEngine(creds, db, setNote);
          if (cancel) {
            // Unmounted mid-boot: a started engine would poll with no owner
            // (the remounted instance installs its own), so stop it here.
            eng.stop();
            return;
          }
          installEngine(eng);
          eng.start(true);
          void eng.refreshAll();
          setStage('ready');
          return;
        }
        if (cancel) return;
        setStage('onboarding');
      } catch (e) {
        setNote(e instanceof Error ? e.message : String(e));
        setStage('fatal');
      }
    })();
    return () => {
      cancel = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // WS1-5: swap the sync cadence when the app moves between foreground/background.
  useEffect(() => {
    if (!engine) return;
    const sub = AppState.addEventListener('change', (state) => {
      engine.setMode(state === 'active');
    });
    return () => sub.remove();
  }, [engine]);

  if (stage === 'booting') {
    return (
      <View style={[styles.center, { backgroundColor: t.bg }]}>
        <Text style={{ color: t.subtext }}>OpenRator — starting…</Text>
        <StatusBar style="auto" />
      </View>
    );
  }

  if (stage === 'fatal') {
    return (
      <View style={[styles.center, { backgroundColor: t.bg }]}>
        <Text style={{ color: t.danger }}>Startup failed: {note}</Text>
        <StatusBar style="auto" />
      </View>
    );
  }

  if (stage === 'onboarding' && ctx) {
    return (
      <OnboardingScreen
        creds={ctx.creds}
        providers={listDescriptors()}
        onDone={async () => {
          const eng = await makeEngine(ctx.creds, ctx.db, setNote);
          installEngine(eng);
          eng.start(true);
          void eng.refreshAll();
          setStage('ready');
        }}
        onError={(m) => setNote(m)}
      />
    );
  }

  if (stage === 'ready' && engine && ctx) {
    const rebuild = (): Promise<void> => {
      const run = (rebuildRef.current ?? Promise.resolve())
        .catch(() => undefined)
        .then(async () => {
          const current = engineRef.current;
          if (current) await current.stop();
          const providers = await ctx.creds.providersWithKeys();
          if (providers.length === 0) {
            installEngine(null);
            setStage('onboarding');
            return;
          }
          let next;
          try {
            next = await makeEngine(ctx.creds, ctx.db, setNote);
          } catch (e) {
            // If building the replacement fails after the old engine was
            // stopped, sync would stay dead while the UI looks ready. Restore
            // the old engine (or a fresh one) so background sync resumes,
            // then surface the original error to the caller.
            try {
              const fallback = current ?? (await makeEngine(ctx.creds, ctx.db, setNote));
              installEngine(fallback);
              fallback.start(true);
            } catch {
              // Nothing else we can do; the original error is the useful one.
            }
            throw e;
          }
          installEngine(next);
          next.start(true);
          void next.refreshAll();
        });
      rebuildRef.current = run;
      return run.finally(() => {
        if (rebuildRef.current === run) rebuildRef.current = null;
      });
    };
    return (
      <Shell
        engine={engine}
        db={ctx.db}
        creds={ctx.creds}
        onAccountsChanged={rebuild}
        onSignOut={async () => {
          await engine.stop();
          try {
            // Data first: creds.clear() attempts every provider and throws
            // after partial deletes — wiping the DB first keeps the two
            // stores consistent if either step fails.
            await clearAllData(ctx.db);
            // clearAllData preserves credential.* rows (only readers are the
            // label fallbacks); delete them instead of writing '' residue.
            await ctx.db.runAsync("DELETE FROM settings WHERE key LIKE 'credential.%'");
            await ctx.creds.clear();
          } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            // Do not restart the OLD engine: its adapters pre-date the wipe.
            // Rebuild a fresh one instead so the remaining providers (those
            // whose credential delete survived) keep syncing; if that also
            // fails, the app is dead anyway and the error is what matters.
            try {
              const fallback = await makeEngine(ctx.creds, ctx.db, setNote);
              installEngine(fallback);
              fallback.start(true);
            } catch {
              // Nothing more we can do; surface the original error.
            }
            setNote(message);
            throw e;
          }
          installEngine(null);
          setStage('onboarding');
        }}
      />
    );
  }

  return null;
}

async function makeEngine(
  creds: CredentialService,
  db: SqlDb,
  onError: (note: string) => void,
): Promise<SyncEngine> {
  const adapters = await createConfiguredAdapters(creds);
  return new SyncEngine(adapters, creds, db, {
    onError: (src, e) => onError(`${src}: ${e.message}`),
  });
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
});