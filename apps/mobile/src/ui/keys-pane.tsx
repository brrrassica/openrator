/**
 * OpenRator — Keys pane (M4.4/4.5, spec §8.4).
 * Current-key card (never the secret) + mgmt-gated key list CRUD
 * (rename / limit / reset / expiry / revoke, double-confirmed) and a
 * create-key flow whose full value is revealed once, copy/test-able,
 * then collapsed and never persisted (keys-flow state machine).
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { SqlDb } from '../store/db';
import { getKeyRows } from '../store/daos';
import { SyncEngine } from '../sync/sync-engine';
import { ProviderId, ProviderManagement } from '../providers/types';
import { AdminKey, KeyRow } from '../core/types';
import { fmtUsd } from './chart-math';
import { initialRevealState, revealReducer, holdsSecret, runSingleFlight } from './keys-flow';
import { useTheme } from './theme';

interface Props {
  engine: SyncEngine;
  db: SqlDb;
  provider?: 'all' | ProviderId;
  onSignOut?: () => void;
}

const RESETS = ['daily', 'weekly', 'monthly'] as const;
type Reset = (typeof RESETS)[number] | '';

/**
 * Human-readable name for a key. OpenRouter returns the human name in `name`
 * and may echo the key hash in `label`; prefer `name`, fall back to a
 * non-hash-like `label`, and otherwise return '' so callers can decide on a
 * placeholder. This keeps rows from reading as a bare hash identifier.
 */
function keyHumanName(ak: AdminKey): string {
  const candidate = (ak.name || ak.label || '').trim();
  if (!candidate) return '';
  if (/^sk-or-/i.test(candidate) || /^[0-9a-f]{16,}$/i.test(candidate)) return '';
  return candidate;
}

/** Display name for a key row, with an explicit placeholder when unnamed. */
function keyDisplayName(ak: AdminKey): string {
  return keyHumanName(ak) || '(unnamed)';
}

export default function KeysPane({ engine, db, provider = 'openrouter', onSignOut }: Props) {
  const t = useTheme();
  const target: ProviderId = provider === 'all' ? 'openrouter' : provider;
  const [key, setKey] = useState<KeyRow | null>(null);
  const [mgmt, setMgmt] = useState<boolean | null>(null);
  const [adminKeys, setAdminKeys] = useState<AdminKey[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const mounted = useRef(true);
  /** True while CreateKeyForm is showing a minted-but-unsaved secret. */
  const createKeySecretRef = useRef(false);

  // Per-invocation cancel check (same fix as home-pane: the shared mounted
  // ref could not tell an in-flight load from the previous provider scope
  // apart); default keeps the mount guard for the onRefresh path.
  const load = useCallback(async (isCancelled: () => boolean = () => !mounted.current) => {
    try {
      const rows = await getKeyRows(db, target);
      const isMgmt = await engine.isManagementKey(target);
      if (isCancelled()) return;
      setKey(rows[0] ?? null);
      setMgmt(isMgmt);
      if (isMgmt) {
        const list = await engine.management.listKeys();
        if (!isCancelled()) setAdminKeys(list);
      }
    } catch (e) {
      if (!isCancelled()) setError(e instanceof Error ? e.message : String(e));
    }
  }, [engine, db, target]);

  useEffect(() => {
    let cancelled = false;
    void load(() => cancelled);
    const unsub = engine.subscribe(() => void load(() => cancelled));
    return () => {
      cancelled = true;
      unsub();
    };
  }, [engine, load]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      await engine.refreshCredits(target);
      await load();
    } catch (e) {
      // refreshCredits rethrows provider failures; without this catch the
      // rejection escaped the `void onRefresh()` call site unhandled and the
      // pane silently showed stale data instead of the failure.
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRefreshing(false);
    }
  }, [engine, load, target]);

  return (
    <ScrollView
      style={{ backgroundColor: t.bg }}
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={() => void onRefresh()} tintColor={t.accent} />
      }
    >
      {error ? (
        <View style={[styles.notice, { backgroundColor: t.warn + '22', borderColor: t.warn + '44' }]}>
          <Text style={{ color: t.warn, fontSize: 12 }}>{error}</Text>
        </View>
      ) : null}

      {key ? <CurrentKeyCard keyRow={key} theme={t} /> : null}

      {mgmt === false ? (
        <View style={[styles.card, { backgroundColor: t.card, borderColor: t.border }]}>
          <Text style={[styles.cardTitle, { color: t.text }]}>Key management locked</Text>
          <Text style={{ color: t.subtext, fontSize: 13, lineHeight: 19 }}>
            Adding a management key unlocks the key list, limits and revoke
            controls. As a standard key you can still watch your own key card.
          </Text>
        </View>
      ) : null}

      {mgmt === true ? (
        <>
          <View style={styles.cardHeader}>
            <Text style={[styles.cardTitle, { color: t.text }]}>Keys ({adminKeys.length})</Text>
            <Pressable
              style={[styles.segment, { borderColor: t.accent }]}
              onPress={() => {
                // The reveal box is the only copy of a minted key: closing
                // the panel while it is on screen (header "cancel", or a
                // later mount/unmount) destroys it forever — the key already
                // exists server-side. Confirm first.
                if (creating && createKeySecretRef.current) {
                  Alert.alert(
                    'Discard the revealed key?',
                    'It was created on OpenRouter and is shown only once. If you have not copied it, it cannot be recovered.',
                    [
                      { text: 'Keep it open', style: 'cancel' },
                      {
                        text: 'Discard',
                        style: 'destructive',
                        onPress: () => {
                          setCreating(false);
                          setEditingId(null);
                        },
                      },
                    ],
                  );
                  return;
                }
                setCreating((c) => !c);
                setEditingId(null);
              }}
              accessibilityRole="button"
            >
              <Text style={{ color: t.accent, fontSize: 12, fontWeight: '700' }}>
                {creating ? 'cancel' : '+ create key'}
              </Text>
            </Pressable>
          </View>

          {creating ? (
            <CreateKeyForm
              theme={t}
              holdsSecretRef={createKeySecretRef}
              onDone={async () => {
                setCreating(false);
                await load();
              }}
              management={engine.management}
            />
          ) : null}

          {adminKeys.map((ak) => (
            <View key={ak.hash} style={[styles.card, { backgroundColor: t.card, borderColor: t.border }]}>
              <Pressable
                style={styles.keyRow}
                onPress={() => setEditingId(editingId === ak.hash ? null : ak.hash)}
                accessibilityRole="button"
              >
                <View style={{ flex: 1, paddingRight: 8 }}>
                  <Text style={{ color: t.subtext, fontSize: 10 }}>
                    {ak.hash.slice(0, 8)} · {fmtUsd(ak.usageMonthly)}/mo
                    {ak.limit > 0 ? ` · limit ${fmtUsd(ak.limit)} (${fmtUsd(ak.limitRemaining)} left)` : ''}
                    {ak.limitReset ? ` · ${ak.limitReset}` : ''}
                  </Text>
                </View>
                <Text
                  style={{ color: t.text, fontSize: 13, fontWeight: '700', textAlign: 'right', flexShrink: 1 }}
                  numberOfLines={1}
                >
                  {keyDisplayName(ak)}
                  {ak.isManagementKey ? ' · mgmt' : ''}
                </Text>
                <Text style={{ color: t.subtext, fontSize: 11, marginLeft: 8 }}>
                  {editingId === ak.hash ? '▴' : '▾'}
                </Text>
              </Pressable>
              {editingId === ak.hash ? (
                <KeyEditor
                  theme={t}
                  adminKey={ak}
                  engine={engine}
                  provider={target}
                  management={engine.management}
                  onDone={async () => {
                    setEditingId(null);
                    await load();
                  }}
                />
              ) : null}
            </View>
          ))}
        </>
      ) : null}
    </ScrollView>
  );
}

// ---- current key ----------------------------------------------------------

function CurrentKeyCard({ keyRow, theme: t }: { keyRow: KeyRow; theme: ReturnType<typeof useTheme> }) {
  return (
    <View style={[styles.card, { backgroundColor: t.card, borderColor: t.border }]}>
      <Text style={[styles.cardTitle, { color: t.text }]}>Current key</Text>
      <View style={styles.keyRow}>
        <View style={{ flex: 1 }}>
          <Text style={{ color: t.text, fontSize: 14, fontWeight: '700' }} numberOfLines={1}>
            {keyRow.label}
            {keyRow.isManagement ? ' · management' : ''}
          </Text>
          <Text style={{ color: t.subtext, fontSize: 10 }}>…{keyRow.hash.slice(0, 12)}</Text>
        </View>
        {keyRow.limit > 0 ? (
          <Text style={{ color: t.text, fontSize: 12, fontWeight: '700' }}>
            {fmtUsd(keyRow.limitRemaining)} / {fmtUsd(keyRow.limit)} left
          </Text>
        ) : null}
      </View>
      <View style={styles.windowRow}>
        <WindowStat label="today" value={fmtUsd(keyRow.usageDaily)} theme={t} />
        <WindowStat label="week" value={fmtUsd(keyRow.usageWeekly)} theme={t} />
        <WindowStat label="month" value={fmtUsd(keyRow.usageMonthly)} theme={t} />
      </View>
      {keyRow.limitReset ? (
        <Text style={{ color: t.subtext, fontSize: 10, marginTop: 4 }}>
          resets {keyRow.limitReset}
          {keyRow.expiresAt ? ` · expires ${keyRow.expiresAt}` : ''}
        </Text>
      ) : null}
    </View>
  );
}

function WindowStat({ label, value, theme: t }: { label: string; value: string; theme: ReturnType<typeof useTheme> }) {
  return (
    <View style={{ flex: 1 }}>
      <Text style={{ color: t.subtext, fontSize: 11 }}>{label}</Text>
      <Text style={{ color: t.text, fontSize: 15, fontWeight: '700' }}>{value}</Text>
    </View>
  );
}

// ---- edit one key ---------------------------------------------------------

function KeyEditor({
  adminKey,
  engine,
  provider,
  management,
  theme: t,
  onDone,
}: {
  adminKey: AdminKey;
  engine: SyncEngine;
  provider: ProviderId;
  management: ProviderManagement;
  theme: ReturnType<typeof useTheme>;
  onDone: () => Promise<void>;
}) {
  const [label, setLabel] = useState(keyHumanName(adminKey));
  const [limit, setLimit] = useState(adminKey.limit > 0 ? String(adminKey.limit) : '');
  const [reset, setReset] = useState<Reset>(adminKey.limitReset ?? '');
  const [expires, setExpires] = useState(adminKey.expiresAt ?? '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const save = async () => {
    setSaving(true);
    setErr(null);
    try {
      // Parse once and reject junk before it reaches the management API:
      // Number('12.5.3') is NaN and JSON.stringify would serialise it as
      // null, silently clearing the limit server-side (issue #68).
      // An empty field stays undefined so `limit` is omitted from the PATCH
      // body, matching CreateKeyForm and the "empty = no limit" placeholder
      // (issue #75).
      let parsedLimit: number | undefined;
      if (limit.trim()) {
        parsedLimit = Number(limit);
        if (!Number.isFinite(parsedLimit) || parsedLimit < 0) {
          setErr('Limit must be a positive number');
          return;
        }
      }
      await management.patchKey(adminKey.hash, {
        label: label.trim() || undefined,
        limit: parsedLimit,
        limitReset: reset || null,
        expiresAt: expires.trim() || null,
      });
      await onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const revoke = () => {
    Alert.alert(
      `Revoke ${keyHumanName(adminKey) || 'key'}?`,
      'This cannot be undone. Requests using this key will start failing immediately.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Revoke',
          style: 'destructive',
          onPress: () => {
            management
              .deleteKey(adminKey.hash)
              .then(async () => {
                // If the revoked key was the one stored on this device, the
                // engine would keep polling a dead credential and the UI
                // would keep showing its usage. Verify and, on 401, drop
                // credential + data like Accounts → remove does.
                await engine.purgeIfRevoked(provider).catch(() => undefined);
              })
              .then(onDone)
              .catch((e) => setErr(e instanceof Error ? e.message : String(e)));
          },
        },
      ],
    );
  };

  return (
    <View style={{ marginTop: 8 }}>
      {err ? (
        <Text style={{ color: t.warn, fontSize: 11, marginBottom: 6 }}>{err}</Text>
      ) : null}
      <TextInput
        style={[styles.input, { color: t.text, borderColor: t.border, backgroundColor: t.bg }]}
        value={label}
        onChangeText={setLabel}
        placeholder="label"
        placeholderTextColor={t.subtext}
      />
      <TextInput
        style={[styles.input, { color: t.text, borderColor: t.border, backgroundColor: t.bg }]}
        value={limit}
        onChangeText={setLimit}
        placeholder="limit ($, empty = no limit)"
        placeholderTextColor={t.subtext}
        keyboardType="numeric"
      />
      <View style={styles.resetRow}>
        {RESETS.map((r) => (
          <Pressable
            key={r}
            style={[styles.segment, { borderColor: r === reset ? t.accent : t.border }]}
            onPress={() => setReset(reset === r ? '' : r)}
            accessibilityRole="radio"
            accessibilityState={{ selected: r === reset }}
          >
            <Text style={{ color: r === reset ? t.accent : t.subtext, fontSize: 11 }}>{r}</Text>
          </Pressable>
        ))}
      </View>
      <TextInput
        style={[styles.input, { color: t.text, borderColor: t.border, backgroundColor: t.bg }]}
        value={expires}
        onChangeText={setExpires}
        placeholder="expires at (ISO, empty = clear)"
        placeholderTextColor={t.subtext}
        autoCapitalize="none"
      />
      <View style={styles.actionRow}>
        <Pressable style={[styles.segment, { borderColor: t.accent }]} onPress={() => void save()} disabled={saving}>
          <Text style={{ color: t.accent, fontSize: 12, fontWeight: '700' }}>{saving ? 'saving…' : 'save'}</Text>
        </Pressable>
        <Pressable style={[styles.segment, { borderColor: t.warn }]} onPress={revoke}>
          <Text style={{ color: t.warn, fontSize: 12, fontWeight: '700' }}>revoke</Text>
        </Pressable>
      </View>
    </View>
  );
}

// ---- create flow (reveal-later, M4.5) -------------------------------------

function CreateKeyForm({
  management,
  theme: t,
  onDone,
  holdsSecretRef,
}: {
  management: ProviderManagement;
  theme: ReturnType<typeof useTheme>;
  onDone: () => Promise<void>;
  /** Mirrors whether a minted-but-unsaved secret is on screen, so the pane's
   * header close button can warn before discarding it. */
  holdsSecretRef: React.MutableRefObject<boolean>;
}) {
  const [label, setLabel] = useState('');
  const [limit, setLimit] = useState('');
  const [reveal, dispatch] = React.useReducer(revealReducer, initialRevealState);
  // Effect, not a render-phase write: a render that never commits (or a
  // batched unmount) would otherwise leave a stale `true` behind.
  React.useEffect(() => {
    holdsSecretRef.current = holdsSecret(reveal);
    return () => {
      holdsSecretRef.current = false;
    };
  }, [holdsSecretRef, reveal]);
  const [creating, setCreating] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<string | null>(null);
  // A repeat press racing the setCreating re-render must not mint a second key.
  const inFlight = useRef(false);

  const create = () =>
    runSingleFlight(inFlight, async () => {
      setCreating(true);
      setErr(null);
      setTestResult(null);
      try {
        // Parse once and reject junk before it reaches the management API:
        // Number('12.5.3') is NaN and JSON.stringify would serialise it as
        // null instead of a number (issue #68).
        let parsedLimit: number | undefined;
        if (limit.trim()) {
          parsedLimit = Number(limit);
          if (!Number.isFinite(parsedLimit) || parsedLimit < 0) {
            setErr('Limit must be a positive number');
            return;
          }
        }
        const created = await management.createKey({
          label: label.trim() || undefined,
          limit: parsedLimit,
        });
        dispatch({ type: 'reveal', keyValue: created.key });
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      } finally {
        setCreating(false);
      }
    });

  const test = async () => {
    if (!reveal.keyValue) return;
    setTestResult('testing…');
    try {
      const keyStatus = await management.testRawKey(reveal.keyValue as string);
      setTestResult(
        `✓ works — ${keyStatus.label}${keyStatus.isManagementKey ? ' (management)' : ''}`,
      );
      dispatch({ type: 'test' });
    } catch (e) {
      setTestResult(`✗ ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <View style={[styles.card, { backgroundColor: t.card, borderColor: t.accent + '66' }]}>
      <Text style={[styles.cardTitle, { color: t.text }]}>Create key</Text>
      <TextInput
        style={[styles.input, { color: t.text, borderColor: t.border, backgroundColor: t.bg }]}
        value={label}
        onChangeText={setLabel}
        placeholder="label (required for future management)"
        placeholderTextColor={t.subtext}
      />
      <TextInput
        style={[styles.input, { color: t.text, borderColor: t.border, backgroundColor: t.bg }]}
        value={limit}
        onChangeText={setLimit}
        placeholder="limit ($, optional)"
        placeholderTextColor={t.subtext}
        keyboardType="numeric"
      />
      {err ? <Text style={{ color: t.warn, fontSize: 11, marginTop: 4 }}>{err}</Text> : null}

      {reveal.status === 'revealed' ? (
        <View style={[styles.revealBox, { backgroundColor: t.bg, borderColor: t.accent + '66' }]}>
          <Text style={{ color: t.subtext, fontSize: 11 }}>
            Show once — copy it now. OpenRator never stores this value.
          </Text>
          <Text selectable style={{ color: t.text, fontSize: 12, marginVertical: 8 }}>
            {reveal.keyValue}
          </Text>
          <View style={styles.actionRow}>
            <Pressable
              style={[styles.segment, { borderColor: t.accent }]}
              onPress={async () => {
                try {
                  await Clipboard.setStringAsync(reveal.keyValue as string);
                  dispatch({ type: 'copy' });
                } catch (e) {
                  // For a show-once secret a failed copy must not be
                  // reported as "copied ✓" — the user would discard the
                  // panel believing the value is saved elsewhere.
                  setErr(
                    e instanceof Error ? `Copy failed: ${e.message}` : 'Copy failed',
                  );
                }
              }}
            >
              <Text style={{ color: t.accent, fontSize: 12, fontWeight: '700' }}>
                {reveal.copiedAt ? 'copied ✓' : 'copy'}
              </Text>
            </Pressable>
            <Pressable style={[styles.segment, { borderColor: t.accent }]} onPress={() => void test()}>
              <Text style={{ color: t.accent, fontSize: 12, fontWeight: '700' }}>
                {reveal.testedAt ? 'tested ✓' : 'test'}
              </Text>
            </Pressable>
            <Pressable
              style={[styles.segment, { borderColor: t.border }]}
              onPress={() => {
                dispatch({ type: 'collapse' });
                void onDone();
              }}
            >
              <Text style={{ color: t.subtext, fontSize: 12 }}>I saved it</Text>
            </Pressable>
          </View>
          {testResult ? (
            <Text style={{ color: t.accent, fontSize: 11, marginTop: 6 }}>{testResult}</Text>
          ) : null}
        </View>
      ) : (
        <Pressable
          style={[styles.segment, { borderColor: t.accent, alignSelf: 'flex-start', marginTop: 8 }]}
          onPress={() => void create()}
          disabled={creating}
        >
          <Text style={{ color: t.accent, fontSize: 12, fontWeight: '700' }}>
            {creating ? 'creating…' : 'create'}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, paddingBottom: 40 },
  card: { borderRadius: 12, borderWidth: 1, padding: 14, marginBottom: 10 },
  cardTitle: { fontSize: 14, fontWeight: '700', marginBottom: 6 },
  cardHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  notice: { borderRadius: 8, borderWidth: 1, padding: 8, marginBottom: 10 },
  keyRow: { flexDirection: 'row', alignItems: 'center', minHeight: 44 },
  windowRow: { flexDirection: 'row', marginTop: 10 },
  segment: {
    borderWidth: 1,
    borderRadius: 8,
    // ≥ 44 px touch target (M5.4 / WCAG 2.5.5)
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 13,
    paddingVertical: 9,
    marginRight: 8,
  },
  input: {
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
    marginBottom: 8,
  },
  resetRow: { flexDirection: 'row', marginBottom: 8 },
  actionRow: { flexDirection: 'row', marginTop: 4 },
  revealBox: { borderRadius: 8, borderWidth: 1, padding: 10, marginTop: 8 },
});