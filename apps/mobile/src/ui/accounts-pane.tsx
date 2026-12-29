/**
 * OpenRator — Accounts pane (M7.7).
 * Add/remove per-provider credentials, store an optional management key, and
 * trigger a full sign-out. Raw keys are written only to secure storage.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { CredentialService } from '../core/credentials';
import {
  clearAllData,
  getManualUsage,
  getProviderSetting,
  upsertManualUsage,
} from '../store/daos';
import { SqlDb } from '../store/db';
import { SyncEngine } from '../sync/sync-engine';
import { listDescriptors } from '../providers/registry';
import { ProviderId } from '../providers/types';
import { useTheme } from './theme';

interface Props {
  engine: SyncEngine;
  db: SqlDb;
  creds: CredentialService;
  onAccountsChanged?: () => void | Promise<void>;
  onSignOut?: () => void | Promise<void>;
}

export default function AccountsPane({
  engine,
  db,
  creds,
  onAccountsChanged,
  onSignOut,
}: Props) {
  const t = useTheme();
  const providers = listDescriptors();
  const [configured, setConfigured] = useState<ProviderId[]>([]);
  const [selected, setSelected] = useState<ProviderId>(providers[0]?.id ?? 'openrouter');
  const [key, setKey] = useState('');
  const [mgmtKey, setMgmtKey] = useState('');
  const [hasStoredMgmt, setHasStoredMgmt] = useState(false);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  // Synchronous guard: a second press in the same render tick must not start a
  // credential write while the first mutation is still stopping the engine.
  const busyRef = useRef(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [manualAmount, setManualAmount] = useState('');
  const [manualSaved, setManualSaved] = useState(false);
  const month = new Date().toISOString().slice(0, 7);

  const load = useCallback(async (isCancelled: () => boolean = () => false) => {
    try {
      const ids = await creds.providersWithKeys();
      if (isCancelled()) return;
      setConfigured(ids);
      const next: Record<string, string> = {};
      for (const id of ids) {
        next[id] =
          (await creds.getLabel(id)) ??
          (await getProviderSetting(db, id, 'account.label')) ??
          (await getProviderSetting(db, id, 'credential.key_hash')) ??
          'saved key';
      }
      if (isCancelled()) return;
      setLabels(next);
    } catch {
      // A failed credential/settings read (e.g. a locked keychain) must not
      // escape the `void load()` call sites unhandled; keep last-known state.
    }
  }, [creds, db]);

  useEffect(() => {
    let cancelled = false;
    void load(() => cancelled);
    const unsub = engine.subscribe(() => void load(() => cancelled));
    return () => {
      // Shell unmounts this pane on every tab switch; without the cancel
      // flag a slow load resolved into setState after unmount.
      cancelled = true;
      unsub();
    };
  }, [engine, load]);

  const descriptor = providers.find((p) => p.id === selected) ?? providers[0];

  // M8.5: load the manual dollar amount when the selected provider changes.
  // Percentage windows now come from the live Go API, not from this form.
  useEffect(() => {
    let cancel = false;
    (async () => {
      const row = await getManualUsage(db, selected, month);
      if (cancel) return;
      setManualAmount(row ? String(row.amountUsd) : '');
      setManualSaved(false);
    })();
    return () => {
      cancel = true;
    };
  }, [db, selected, month]);

  // Load the stored credential state for the selected provider. The secret
  // is never pre-filled, but the pane must know whether a management key is
  // already stored so a blank field does not erase it.
  useEffect(() => {
    let cancel = false;
    setMgmtKey('');
    (async () => {
      const storedMgmt = await creds.getManagementKey(selected);
      if (cancel) return;
      setHasStoredMgmt(storedMgmt !== null);
    })();
    return () => {
      cancel = true;
    };
  }, [creds, selected]);

  const add = async () => {
    if (busy || busyRef.current || !descriptor) return;
    if (!descriptor.keyPattern.test(key.trim())) {
      setError(descriptor.keyHint);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const managementKey = mgmtKey.trim();
      const isManagement = await creds.isManagementFlag(selected);
      await creds.saveKey(key, isManagement, selected);
      if (descriptor.supportsManagementKey && managementKey) {
        await creds.saveManagementKey(managementKey, selected);
        setHasStoredMgmt(true);
      }
      setKey('');
      setMgmtKey('');
      await load();
      await onAccountsChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const removeManagementKey = async () => {
    if (busy || busyRef.current || !descriptor) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await creds.saveManagementKey(null, selected);
      setHasStoredMgmt(false);
      setMgmtKey('');
      await onAccountsChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const saveManual = async () => {
    if (busy || busyRef.current || !descriptor) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const amount = Number(manualAmount);
      await upsertManualUsage(db, {
        provider: selected,
        month,
        amountUsd: Number.isFinite(amount) && amount > 0 ? amount : 0,
        note: 'manual',
        updatedAt: new Date().toISOString(),
      });
      setManualSaved(true);
      await onAccountsChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const remove = async (id: ProviderId) => {
    if (busy || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    let rebuilt = false;
    try {
      // Drain in-flight refreshes before deleting the credential and cache:
      // a refresh that already read the credential can otherwise write key
      // rows, settings, activity, or rollups back after the wipe. The rebuild
      // triggered by onAccountsChanged starts a fresh engine afterwards.
      await engine.stop();
      await creds.clearProvider(id);
      await clearAllData(db, id);
      await load();
      rebuilt = true;
      await onAccountsChanged?.();
    } catch (e) {
      // Do not `engine.start(true)` on the closed-over engine: onAccountsChanged
      // (App.rebuild) may already have stopped/replaced it, so starting the
      // stale object here would double-poll. Ask App to rebuild a fresh
      // engine instead — but only if the success path did not already run
      // one (a chained failure must not stop and rebuild again).
      if (!rebuilt) {
        try {
          await onAccountsChanged?.();
        } catch {
          // surfaced with the original error
        }
      }
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const signOut = async () => {
    if (!onSignOut || signingOut) return;
    setSigningOut(true);
    setError(null);
    try {
      await onSignOut();
    } catch (e) {
      // Keep the user on the current screen: a partial teardown must be
      // visible instead of silently dropping them on onboarding.
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSigningOut(false);
    }
  };

  const confirmSignOut = () => {
    if (!onSignOut || signingOut) return;
    Alert.alert(
      'Sign out all providers?',
      'This removes every credential and wipes cached usage data from this device.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Sign out', style: 'destructive', onPress: () => void signOut() },
      ],
    );
  };

  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={styles.content}>
      <View style={[styles.card, { backgroundColor: t.card, borderColor: t.border }]}>
        <Text style={[styles.cardTitle, { color: t.text }]}>Connected providers</Text>
        {configured.length === 0 ? (
          <Text style={{ color: t.subtext, fontSize: 13 }}>No providers connected.</Text>
        ) : (
          configured.map((id) => {
            const d = providers.find((p) => p.id === id);
            return (
              <View key={id} style={styles.row}>
                <View style={{ flex: 1 }}>
                  <Text style={{ color: t.text, fontSize: 14, fontWeight: '700' }}>
                    {d?.displayName ?? id}
                  </Text>
                  <Text style={{ color: t.subtext, fontSize: 10 }}>
                    {labels[id] ?? 'saved key'}
                  </Text>
                </View>
                <Pressable
                  style={[styles.segment, { borderColor: t.warn }]}
                  onPress={() => void remove(id)}
                  disabled={busy}
                  accessibilityRole="button"
                >
                  <Text style={{ color: t.warn, fontSize: 12, fontWeight: '700' }}>remove</Text>
                </Pressable>
              </View>
            );
          })
        )}
      </View>

      <View style={[styles.card, { backgroundColor: t.card, borderColor: t.border }]}>
        <Text style={[styles.cardTitle, { color: t.text }]}>Add a provider</Text>
        <View style={styles.providerRow}>
          {providers.map((p) => {
            const active = p.id === selected;
            return (
              <Pressable
                key={p.id}
                style={[styles.segment, { borderColor: active ? t.accent : t.border }]}
                onPress={() => {
                  if (p.id === selected) return;
                  setSelected(p.id);
                  setKey('');
                  setMgmtKey('');
                  setError(null);
                }}
                accessibilityRole="radio"
                accessibilityState={{ selected: active }}
              >
                <Text style={{ color: active ? t.accent : t.subtext, fontSize: 12 }}>
                  {p.displayName}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <TextInput
          style={[styles.input, { color: t.text, borderColor: t.border, backgroundColor: t.bg }]}
          value={key}
          onChangeText={setKey}
          placeholder="primary key"
          placeholderTextColor={t.subtext}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
        />
        {descriptor?.supportsManagementKey ? (
          <>
            <TextInput
              style={[styles.input, { color: t.text, borderColor: t.border, backgroundColor: t.bg }]}
              value={mgmtKey}
              onChangeText={setMgmtKey}
              placeholder={
                hasStoredMgmt
                  ? 'management key saved — enter a new one to replace'
                  : 'management key (optional)'
              }
              placeholderTextColor={t.subtext}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
            />
            {hasStoredMgmt ? (
              <View style={styles.mgmtRow}>
                <Text style={{ color: t.subtext, fontSize: 11, flex: 1 }}>
                  Management key stored on this device.
                </Text>
                <Pressable
                  style={[styles.segment, { borderColor: t.warn, marginRight: 0 }]}
                  onPress={() => void removeManagementKey()}
                  disabled={busy}
                  accessibilityRole="button"
                >
                  <Text style={{ color: t.warn, fontSize: 12, fontWeight: '700' }}>
                    remove
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </>
        ) : null}
        {error ? <Text style={{ color: t.warn, fontSize: 12, marginTop: 6 }}>{error}</Text> : null}
        <Pressable
          style={[styles.segment, { borderColor: t.accent, alignSelf: 'flex-start', marginTop: 10 }]}
          onPress={() => void add()}
          disabled={busy}
          accessibilityRole="button"
        >
          <Text style={{ color: t.accent, fontSize: 12, fontWeight: '700' }}>
            {busy ? 'saving…' : 'save provider'}
          </Text>
        </Pressable>
      </View>

      {descriptor?.capabilities.manualBudget ? (
        <View style={[styles.card, { backgroundColor: t.card, borderColor: t.border }]}>
          <View style={styles.row}>
            <Text style={[styles.cardTitle, { color: t.text, flex: 1, marginBottom: 0 }]}>
              Manual tracking — {descriptor.displayName}
            </Text>
            <View style={[styles.segment, { borderColor: t.border, paddingVertical: 3 }]}>
              <Text style={{ color: t.subtext, fontSize: 10 }}>user-entered</Text>
            </View>
          </View>
          <Text style={{ color: t.subtext, fontSize: 12, marginTop: 6, lineHeight: 18 }}>
            {descriptor.capabilities.planWindows
              ? 'Percentage windows sync automatically from the OpenCode Go API. You can still record this month’s dollar amount manually.'
              : 'OpenCode Zen reports balances in microcents. Until its balance API is verified, enter this month’s spend manually.'}
          </Text>

          <Text style={[styles.fieldLabel, { color: t.text }]}>This month’s amount (USD, {month})</Text>
          <TextInput
            style={[styles.input, { color: t.text, borderColor: t.border, backgroundColor: t.bg }]}
            value={manualAmount}
            onChangeText={setManualAmount}
            placeholder="0.00"
            placeholderTextColor={t.subtext}
            keyboardType="numeric"
          />

          <Pressable
            style={[styles.segment, { borderColor: t.accent, alignSelf: 'flex-start', marginTop: 10 }]}
            onPress={() => void saveManual()}
            disabled={busy}
            accessibilityRole="button"
          >
            <Text style={{ color: t.accent, fontSize: 12, fontWeight: '700' }}>
              {busy ? 'saving…' : manualSaved ? 'saved ✓' : 'save manual values'}
            </Text>
          </Pressable>
          {manualSaved ? (
            <Text style={{ color: t.ok, fontSize: 11, marginTop: 6 }}>
              Saved — Home and Spend now include this manual value.
            </Text>
          ) : null}
        </View>
      ) : null}

      <View style={[styles.card, { backgroundColor: t.card, borderColor: t.border }]}>
        <Text style={[styles.cardTitle, { color: t.text }]}>Sign out</Text>
        <Text style={{ color: t.subtext, fontSize: 13, lineHeight: 19 }}>
          Removes every provider credential from secure storage and wipes cached
          usage data from this device.
        </Text>
        {onSignOut ? (
          <Pressable
            style={[styles.segment, { borderColor: t.danger, alignSelf: 'flex-start', marginTop: 10 }]}
            onPress={confirmSignOut}
            disabled={signingOut}
            accessibilityRole="button"
          >
            <Text style={{ color: t.danger, fontSize: 12, fontWeight: '700' }}>
              {signingOut ? 'signing out…' : 'sign out all providers'}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, paddingBottom: 40 },
  card: { borderRadius: 12, borderWidth: 1, padding: 14, marginBottom: 10 },
  cardTitle: { fontSize: 15, fontWeight: '700', marginBottom: 8 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#8888',
  },
  providerRow: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: 8 },
  mgmtRow: { flexDirection: 'row', alignItems: 'center', marginTop: 8 },
  segment: {
    borderWidth: 1,
    borderRadius: 8,
    // ≥ 44 px touch target (M5.4 / WCAG 2.5.5)
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 12,
    paddingVertical: 9,
    marginRight: 8,
  },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    fontSize: 13,
    marginTop: 8,
  },
  fieldLabel: { fontSize: 12, fontWeight: '600', marginTop: 10 },
});
