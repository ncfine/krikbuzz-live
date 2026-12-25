import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BallEvent,
  ChatMessage,
  InningsSummaryPayload,
  LeaderboardEntry,
  MatchState,
  PredictionBucket,
  UserPublic
} from '../../shared/types.js';
import {
  ballChipLabel,
  getActiveInnings,
  reduceBall
} from '../../shared/reducer.js';
import { DEMO_MATCH_ID, DEMO_TEAMS } from '../../shared/teams.js';
import { LiveMatchSocket, type ConnectionStatus } from './ws.js';

const MATCH_ID = DEMO_MATCH_ID;
const TOKEN_KEY = 'krikbuzz_token';
const USER_KEY = 'krikbuzz_user';
const CACHE_KEY = 'krikbuzz_cached_state';

type TabId = 'live' | 'predict' | 'leaderboard' | 'chat' | 'ask';
const TABS: Array<{ id: TabId; label: string }> = [
  { id: 'live', label: 'Live' },
  { id: 'predict', label: 'Predict' },
  { id: 'leaderboard', label: 'Board' },
  { id: 'chat', label: 'Chat' },
  { id: 'ask', label: 'Ask' }
];

const SUGGESTED_QUESTIONS = [
  'Who is the top scorer?',
  'What is the run rate?',
  'Who is the best bowler?',
  'Current partnership?',
  'Last wicket?',
  'How many boundaries?'
];

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const buf = new ArrayBuffer(raw.length);
  const arr = new Uint8Array(buf);
  for (let i = 0; i < raw.length; i++) {
    arr[i] = raw.charCodeAt(i);
  }
  return arr;
}

function decodeHtml(str: string): string {
  const txt = document.createElement('textarea');
  txt.innerHTML = str;
  return txt.value;
}

export function App(): React.ReactElement {
  const [tab, setTab] = useState<TabId>('live');
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [matchState, setMatchState] = useState<MatchState | null>(() => {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      return raw ? (JSON.parse(raw) as MatchState) : null;
    } catch {
      return null;
    }
  });
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [summary, setSummary] = useState<InningsSummaryPayload | null>(null);

  // Auth
  const [token, setToken] = useState<string | null>(() => localStorage.getItem(TOKEN_KEY));
  const [user, setUser] = useState<UserPublic | null>(() => {
    try {
      const raw = localStorage.getItem(USER_KEY);
      return raw ? (JSON.parse(raw) as UserPublic) : null;
    } catch {
      return null;
    }
  });
  const [authModal, setAuthModal] = useState<'login' | 'signup' | null>(null);
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authName, setAuthName] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);

  // Predict
  const [predBusy, setPredBusy] = useState(false);
  const [predMsg, setPredMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [submittedOvers, setSubmittedOvers] = useState<Record<string, PredictionBucket>>({});

  // Chat
  const [chatInput, setChatInput] = useState('');
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatBusy, setChatBusy] = useState(false);

  // Ask
  const [askInput, setAskInput] = useState('');
  const [askAnswer, setAskAnswer] = useState<string | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const [askBusy, setAskBusy] = useState(false);
  const [listening, setListening] = useState(false);

  // Push
  const [pushState, setPushState] = useState<'idle' | 'subscribed' | 'unsupported'>(() =>
    'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window
      ? 'idle'
      : 'unsupported'
  );

  // Banner for latest special event
  const [banner, setBanner] = useState<{ kind: 'wicket' | 'four' | 'six'; text: string } | null>(null);
  const bannerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showBannerForBall = useCallback((ball: BallEvent) => {
    let next: { kind: 'wicket' | 'four' | 'six'; text: string } | null = null;
    if (ball.wicket) {
      next = { kind: 'wicket', text: `WICKET! ${ball.wicket.playerOut} (${ball.wicket.kind})` };
    } else if (ball.runsBat === 6) {
      next = { kind: 'six', text: `SIX! ${ball.striker} sends it over the rope!` };
    } else if (ball.runsBat === 4) {
      next = { kind: 'four', text: `FOUR! ${ball.striker} finds the boundary!` };
    }
    if (next) {
      setBanner(next);
      if (bannerTimer.current) clearTimeout(bannerTimer.current);
      bannerTimer.current = setTimeout(() => setBanner(null), 4500);
    }
  }, []);

  const persistState = useCallback((next: MatchState) => {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(next));
    } catch {
      // ignore quota errors
    }
  }, []);

  const fetchSnapshot = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await fetch(`/api/matches/${MATCH_ID}/state`);
      if (!res.ok) throw new Error(`Failed to load match (${res.status})`);
      const data = (await res.json()) as {
        state: MatchState;
        leaderboard: LeaderboardEntry[];
        chat: ChatMessage[];
        summary: InningsSummaryPayload | null;
      };
      setMatchState(data.state);
      persistState(data.state);
      setLeaderboard(data.leaderboard);
      setChat(data.chat);
      setSummary(data.summary);
      setLoading(false);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to reach server');
      setLoading(false);
    }
  }, [persistState]);

  useEffect(() => {
    fetchSnapshot();
    const sock = new LiveMatchSocket({
      matchId: MATCH_ID,
      onStatus: setStatus,
      onMessage: (msg) => {
        if (msg.type === 'state') {
          setMatchState(msg.state);
          persistState(msg.state);
          setLeaderboard(msg.leaderboard);
          setChat(msg.chat);
          if (msg.summary) setSummary(msg.summary);
          setLoading(false);
          setLoadError(null);
        } else if (msg.type === 'ball') {
          setMatchState((prev) => {
            if (!prev) return prev;
            const next = reduceBall(prev, msg, DEMO_TEAMS);
            persistState(next);
            return next;
          });
          showBannerForBall(msg);
          setLoading(false);
        } else if (msg.type === 'leaderboard') {
          setLeaderboard(msg.leaderboard);
        } else if (msg.type === 'chat') {
          setChat((prev) => {
            if (prev.some((m) => m.id === msg.id)) return prev;
            return [...prev.slice(-99), msg];
          });
        } else if (msg.type === 'summary') {
          setSummary(msg);
        }
      },
      onGapBalls: (balls) => {
        setMatchState((prev) => {
          if (!prev) return prev;
          let next = prev;
          for (const b of balls.sort((a, c) => a.seq - c.seq)) {
            next = reduceBall(next, b, DEMO_TEAMS);
          }
          persistState(next);
          return next;
        });
      }
    });
    sock.connect();
    return () => sock.disconnect();
  }, [fetchSnapshot, persistState, showBannerForBall]);

  const activeInnings = useMemo(
    () => (matchState ? getActiveInnings(matchState) : null),
    [matchState]
  );

  const openPred = matchState?.openPrediction ?? null;
  const openPredKey = openPred ? `${openPred.cycle}:${openPred.innings}:${openPred.over}` : null;
  const legalInCurrentOver = activeInnings
    ? activeInnings.currentOverBalls.filter((b) => b.legal).length
    : 0;
  const ballsUntilLock = openPred
    ? Math.max(0, 6 - legalInCurrentOver)
    : 0;

  const speechSupported = useMemo(() => {
    const w = window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
    return Boolean(w.SpeechRecognition || w.webkitSpeechRecognition);
  }, []);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authModal) return;
    setAuthError(null);
    setAuthBusy(true);
    try {
      const endpoint = authModal === 'signup' ? '/api/auth/signup' : '/api/auth/login';
      const body =
        authModal === 'signup'
          ? { email: authEmail, password: authPassword, name: authName }
          : { email: authEmail, password: authPassword };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const data = await res.json();
      if (!res.ok) {
        setAuthError(data?.error?.message || 'Authentication failed');
        return;
      }
      setToken(data.token);
      setUser(data.user);
      localStorage.setItem(TOKEN_KEY, data.token);
      localStorage.setItem(USER_KEY, JSON.stringify(data.user));
      setAuthModal(null);
      setAuthPassword('');
    } catch {
      setAuthError('Network error. Please try again.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = () => {
    setToken(null);
    setUser(null);
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  };

  const submitPrediction = async (bucket: PredictionBucket) => {
    if (!token || !user) {
      setAuthModal('login');
      return;
    }
    if (!openPred) return;
    setPredBusy(true);
    setPredMsg(null);
    try {
      const res = await fetch(`/api/matches/${MATCH_ID}/predictions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          innings: openPred.innings,
          over: openPred.over,
          bucket
        })
      });
      const data = await res.json();
      if (!res.ok) {
        setPredMsg({ ok: false, text: data?.error?.message || 'Could not submit prediction' });
        return;
      }
      if (openPredKey) {
        setSubmittedOvers((prev) => ({ ...prev, [openPredKey]: bucket }));
      }
      setPredMsg({
        ok: true,
        text: `Locked in ${bucket} runs for Innings ${openPred.innings}, Over ${openPred.over}!`
      });
    } catch {
      setPredMsg({ ok: false, text: 'Network error submitting prediction.' });
    } finally {
      setPredBusy(false);
    }
  };

  const handleSendChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !user) {
      setAuthModal('login');
      return;
    }
    const text = chatInput.trim();
    if (!text) return;
    setChatBusy(true);
    setChatError(null);
    try {
      const res = await fetch(`/api/matches/${MATCH_ID}/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ text })
      });
      const data = await res.json();
      if (!res.ok) {
        setChatError(data?.error?.message || 'Message could not be sent');
        return;
      }
      setChatInput('');
    } catch {
      setChatError('Network error sending message.');
    } finally {
      setChatBusy(false);
    }
  };

  const handleAsk = async (questionOverride?: string) => {
    const question = (questionOverride ?? askInput).trim();
    if (!question) return;
    setAskBusy(true);
    setAskError(null);
    try {
      const res = await fetch(`/api/matches/${MATCH_ID}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question })
      });
      const data = await res.json();
      if (!res.ok) {
        setAskError(data?.error?.message || 'Could not ask match');
        return;
      }
      setAskAnswer(data.answer);
    } catch {
      setAskError('Network error. Retry in a moment.');
    } finally {
      setAskBusy(false);
    }
  };

  const handleVoiceAsk = () => {
    const w = window as unknown as {
      SpeechRecognition?: new () => {
        lang: string;
        onresult: (ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
        onerror: () => void;
        onend: () => void;
        start: () => void;
      };
      webkitSpeechRecognition?: new () => {
        lang: string;
        onresult: (ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
        onerror: () => void;
        onend: () => void;
        start: () => void;
      };
    };
    const Rec = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!Rec) return;
    const rec = new Rec();
    rec.lang = 'en-IN';
    setListening(true);
    rec.onresult = (ev) => {
      const transcript = ev.results?.[0]?.[0]?.transcript || '';
      if (transcript) {
        setAskInput(transcript);
        handleAsk(transcript);
      }
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    rec.start();
  };

  const handleEnablePush = async () => {
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') return;
      const keyRes = await fetch('/api/push/vapid-key');
      const { publicKey } = (await keyRes.json()) as { publicKey: string };
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey)
      });
      await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify(sub.toJSON())
      });
      setPushState('subscribed');
    } catch {
      // ignore
    }
  };

  const handleTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setTab(TABS[(idx + 1) % TABS.length].id);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setTab(TABS[(idx - 1 + TABS.length) % TABS.length].id);
    }
  };

  const chipClass = (label: string) => {
    if (label === 'W') return 'ball-chip chip-W';
    if (label === '4') return 'ball-chip chip-4';
    if (label === '6') return 'ball-chip chip-6';
    if (label.includes('Wd') || label.includes('Nb') || label.includes('B') || label.includes('Lb')) {
      return 'ball-chip chip-extra';
    }
    return 'ball-chip';
  };

  const feedBalls = useMemo(
    () => (matchState ? [...matchState.recentBalls].reverse().slice(0, 20) : []),
    [matchState]
  );

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true" />
          <div>
            <h1 className="brand-title">Krikbuzz Live</h1>
            <span className="brand-sub">T20 Broadcast &bull; MUM vs BLR</span>
          </div>
        </div>

        <div className="topbar-actions">
          <span className={`status-pill ${status}`} aria-label={`Connection status: ${status}`}>
            <span className="status-dot" aria-hidden="true" />
            {status}
          </span>
          {pushState === 'idle' && (
            <button type="button" className="btn btn-sm" onClick={handleEnablePush}>
              Alerts
            </button>
          )}
          {pushState === 'subscribed' && (
            <span className="status-pill live">Alerts On</span>
          )}
          {user ? (
            <button type="button" className="btn btn-sm" onClick={handleLogout}>
              {user.name} (Out)
            </button>
          ) : (
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setAuthModal('login')}>
              Sign in
            </button>
          )}
        </div>
      </header>

      {/* Sticky Scoreboard */}
      <section className="scoreboard" aria-live="polite" aria-label="Live scoreboard">
        {loading && !matchState ? (
          <>
            <div className="skeleton lg" />
            <div className="skeleton" />
          </>
        ) : matchState ? (
          <>
            <div className="score-row">
              <div>
                <div className="team-label">
                  {matchState.battingTeam} &bull; Inn {matchState.innings}
                </div>
                <div>
                  <span className="score-main">
                    {matchState.runs}/{matchState.wickets}
                  </span>
                  <span className="score-overs">({matchState.overs} ov)</span>
                </div>
              </div>
              <div className="score-metrics">
                <span className="metric-chip">CRR {matchState.runRate.toFixed(2)}</span>
                {matchState.target !== null && (
                  <span className="metric-chip">Target {matchState.target}</span>
                )}
                {matchState.requiredRate !== null && (
                  <span className="metric-chip">RRR {matchState.requiredRate.toFixed(2)}</span>
                )}
                {matchState.freeHit && <span className="freehit-badge">Free Hit</span>}
              </div>
            </div>

            <div className="creases-row">
              {matchState.striker && (
                <span className="crease-item">
                  <strong>{matchState.striker}*</strong>{' '}
                  {activeInnings?.batters[matchState.striker]?.runs ?? 0}(
                  {activeInnings?.batters[matchState.striker]?.balls ?? 0})
                </span>
              )}
              {matchState.nonStriker && (
                <span className="crease-item">
                  <strong>{matchState.nonStriker}</strong>{' '}
                  {activeInnings?.batters[matchState.nonStriker]?.runs ?? 0}(
                  {activeInnings?.batters[matchState.nonStriker]?.balls ?? 0})
                </span>
              )}
              {matchState.bowler && (
                <span className="crease-item">
                  Bowl: <strong>{matchState.bowler}</strong>{' '}
                  {activeInnings?.bowlers[matchState.bowler]?.wickets ?? 0}/
                  {activeInnings?.bowlers[matchState.bowler]?.runs ?? 0}
                </span>
              )}
            </div>

            {banner && (
              <div className={`event-banner ${banner.kind}`} role="status">
                {banner.text}
              </div>
            )}

            {status === 'offline' && matchState.lastUpdatedTs && (
              <div className="offline-note">
                Offline cached scorecard &bull; Last updated{' '}
                {new Date(matchState.lastUpdatedTs).toLocaleTimeString()}
              </div>
            )}
          </>
        ) : (
          <div className="alert alert-error">
            <span>{loadError || 'Unable to load scoreboard.'}</span>
            <button type="button" className="btn btn-sm" onClick={fetchSnapshot}>
              Retry
            </button>
          </div>
        )}
      </section>

      {/* Keyboard-accessible tabs */}
      <nav className="tabs" role="tablist" aria-label="Match sections">
        {TABS.map((t, idx) => (
          <button
            key={t.id}
            id={`tab-${t.id}`}
            role="tab"
            type="button"
            className="tab-btn"
            aria-selected={tab === t.id}
            aria-controls={`panel-${t.id}`}
            tabIndex={tab === t.id ? 0 : -1}
            onClick={() => setTab(t.id)}
            onKeyDown={(e) => handleTabKeyDown(e, idx)}
          >
            {t.label}
          </button>
        ))}
      </nav>

      {/* Tab Panels */}
      <main>
        {tab === 'live' && (
          <div id="panel-live" role="tabpanel" aria-labelledby="tab-live">
            {summary && (
              <section className="panel" aria-label="Innings summary">
                <h2 className="panel-title">
                  <span>Innings {summary.innings} Highlights</span>
                  <span className={`source-tag ${summary.source}`}>{summary.source}</span>
                </h2>
                <ul className="summary-list">
                  {summary.highlights.map((h, i) => (
                    <li key={i}>{h}</li>
                  ))}
                </ul>
              </section>
            )}

            <section className="panel" aria-label="Current over timeline">
              <h2 className="panel-title">
                <span>This Over</span>
                <span className="score-overs">
                  Over {activeInnings?.currentOverBalls[0]?.over ?? 1}
                </span>
              </h2>
              {activeInnings && activeInnings.currentOverBalls.length > 0 ? (
                <div className="over-timeline">
                  {activeInnings.currentOverBalls.map((b) => {
                    const label = ballChipLabel(b);
                    return (
                      <span key={b.seq} className={chipClass(label)} title={b.commentary}>
                        {label}
                      </span>
                    );
                  })}
                </div>
              ) : (
                <div className="empty-state">Waiting for the next delivery...</div>
              )}
            </section>

            <section className="panel" aria-label="Ball by ball commentary">
              <h2 className="panel-title">Ball-by-Ball</h2>
              {loading && feedBalls.length === 0 ? (
                <>
                  <div className="skeleton lg" />
                  <div className="skeleton lg" />
                </>
              ) : loadError && feedBalls.length === 0 ? (
                <div className="alert alert-error">
                  <span>{loadError}</span>
                  <button type="button" className="btn btn-sm" onClick={fetchSnapshot}>
                    Retry
                  </button>
                </div>
              ) : feedBalls.length === 0 ? (
                <div className="empty-state">No deliveries yet in this cycle.</div>
              ) : (
                <div className="feed-list">
                  {feedBalls.map((b) => {
                    const cls = b.wicket
                      ? 'feed-item highlight-wicket'
                      : b.runsBat === 6
                        ? 'feed-item highlight-six'
                        : b.runsBat === 4
                          ? 'feed-item highlight-four'
                          : 'feed-item';
                    return (
                      <article key={b.seq} className={cls}>
                        <div className="feed-over">
                          {b.over}.{b.ball}
                        </div>
                        <div>
                          <div className="feed-text">{b.commentary}</div>
                          <div className="feed-meta">
                            <span>
                              {b.bowler} to {b.striker}
                            </span>
                            <span className={`source-tag ${b.commentarySource}`}>
                              {b.commentarySource}
                            </span>
                            <span>
                              {b.score.runs}/{b.score.wickets}
                            </span>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {tab === 'predict' && (
          <section id="panel-predict" role="tabpanel" aria-labelledby="tab-predict" className="panel">
            <h2 className="panel-title">
              <span>Over Run Prediction</span>
              {openPred && (
                <span className="metric-chip">
                  Locks in ~{ballsUntilLock} ball{ballsUntilLock === 1 ? '' : 's'}
                </span>
              )}
            </h2>
            {!openPred ? (
              <div className="empty-state">Waiting for the next open over...</div>
            ) : (
              <>
                <p style={{ margin: '0 0 8px', fontSize: '0.9rem' }}>
                  Predict total runs (including extras) for{' '}
                  <strong>
                    Innings {openPred.innings}, Over {openPred.over}
                  </strong>
                  . Exact: <strong>10 pts</strong>, adjacent: <strong>3 pts</strong>.
                </p>

                <div className="bucket-grid">
                  {(['0-5', '6-10', '11+'] as PredictionBucket[]).map((bucket) => {
                    const selected = openPredKey ? submittedOvers[openPredKey] === bucket : false;
                    return (
                      <button
                        key={bucket}
                        type="button"
                        disabled={predBusy || Boolean(openPredKey && submittedOvers[openPredKey])}
                        className={`bucket-btn ${selected ? 'selected' : ''}`}
                        onClick={() => submitPrediction(bucket)}
                      >
                        <span className="bucket-val">{bucket}</span>
                        <span className="bucket-sub">runs</span>
                      </button>
                    );
                  })}
                </div>

                {!user && (
                  <div className="alert alert-ok">
                    <span>Sign in to lock in predictions and climb the board.</span>
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => setAuthModal('login')}>
                      Sign in
                    </button>
                  </div>
                )}

                {predMsg && (
                  <div className={`alert ${predMsg.ok ? 'alert-ok' : 'alert-error'}`}>
                    <span>{predMsg.text}</span>
                  </div>
                )}
              </>
            )}
          </section>
        )}

        {tab === 'leaderboard' && (
          <section id="panel-leaderboard" role="tabpanel" aria-labelledby="tab-leaderboard" className="panel">
            <h2 className="panel-title">
              <span>Live Leaderboard</span>
              <button type="button" className="btn btn-sm" onClick={fetchSnapshot}>
                Refresh
              </button>
            </h2>
            {leaderboard.length === 0 ? (
              <div className="empty-state">
                No scored predictions yet. Predict the next over to get on the board!
              </div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Rank</th>
                      <th>Fan</th>
                      <th className="num">Points</th>
                    </tr>
                  </thead>
                  <tbody>
                    {leaderboard.map((row) => (
                      <tr key={row.userId}>
                        <td>#{row.rank}</td>
                        <td>{decodeHtml(row.name)}</td>
                        <td className="num">{row.points}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {tab === 'chat' && (
          <section id="panel-chat" role="tabpanel" aria-labelledby="tab-chat" className="panel">
            <h2 className="panel-title">Fan Chat</h2>
            <div className="chat-log" aria-live="polite">
              {chat.length === 0 ? (
                <div className="empty-state">Be the first to cheer in chat!</div>
              ) : (
                chat.map((m) => (
                  <div key={m.id} className="chat-msg">
                    <span className="chat-author">{decodeHtml(m.name)}:</span>
                    <span>{decodeHtml(m.text)}</span>
                  </div>
                ))
              )}
            </div>

            {chatError && (
              <div className="alert alert-error">
                <span>{chatError}</span>
              </div>
            )}

            <form className="form-row" onSubmit={handleSendChat}>
              <label htmlFor="chat-input" className="sr-only" style={{ position: 'absolute', left: '-9999px' }}>
                Chat message
              </label>
              <input
                id="chat-input"
                type="text"
                className="input"
                maxLength={300}
                placeholder={user ? 'Say something about the match...' : 'Sign in to join chat'}
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                disabled={chatBusy}
              />
              <button type="submit" className="btn btn-primary" disabled={chatBusy}>
                {user ? 'Send' : 'Sign in'}
              </button>
            </form>
          </section>
        )}

        {tab === 'ask' && (
          <section id="panel-ask" role="tabpanel" aria-labelledby="tab-ask" className="panel">
            <h2 className="panel-title">Ask the Match</h2>
            <p style={{ margin: '0 0 10px', fontSize: '0.84rem', color: 'var(--text-muted)' }}>
              Every number is computed directly from stored balls. No guesses, no hallucinations.
            </p>
            <form
              className="form-row"
              onSubmit={(e) => {
                e.preventDefault();
                handleAsk();
              }}
            >
              <label htmlFor="ask-input" style={{ position: 'absolute', left: '-9999px' }}>
                Ask a question about the match
              </label>
              <input
                id="ask-input"
                type="text"
                className="input"
                maxLength={300}
                placeholder="Who is the top scorer?"
                value={askInput}
                onChange={(e) => setAskInput(e.target.value)}
                disabled={askBusy}
              />
              {speechSupported && (
                <button
                  type="button"
                  className="btn"
                  onClick={handleVoiceAsk}
                  aria-label="Ask with voice"
                >
                  {listening ? '...' : 'Mic'}
                </button>
              )}
              <button type="submit" className="btn btn-primary" disabled={askBusy}>
                Ask
              </button>
            </form>

            <div className="suggest-row">
              {SUGGESTED_QUESTIONS.map((q) => (
                <button
                  key={q}
                  type="button"
                  className="suggest-chip"
                  onClick={() => {
                    setAskInput(q);
                    handleAsk(q);
                  }}
                >
                  {q}
                </button>
              ))}
            </div>

            {askError && (
              <div className="alert alert-error">
                <span>{askError}</span>
                <button type="button" className="btn btn-sm" onClick={() => handleAsk()}>
                  Retry
                </button>
              </div>
            )}

            {askAnswer && (
              <div className="ask-answer" role="status">
                {askAnswer}
              </div>
            )}
          </section>
        )}
      </main>

      {/* Auth Modal */}
      {authModal && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="auth-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setAuthModal(null);
          }}
        >
          <div className="modal-card">
            <h2 id="auth-modal-title" className="panel-title">
              <span>{authModal === 'login' ? 'Sign In' : 'Create Fan Account'}</span>
              <button type="button" className="btn btn-sm" onClick={() => setAuthModal(null)}>
                Close
              </button>
            </h2>

            <form onSubmit={handleAuthSubmit}>
              {authModal === 'signup' && (
                <div className="field">
                  <label htmlFor="auth-name">Name</label>
                  <input
                    id="auth-name"
                    className="input"
                    required
                    value={authName}
                    onChange={(e) => setAuthName(e.target.value)}
                  />
                </div>
              )}
              <div className="field">
                <label htmlFor="auth-email">Email</label>
                <input
                  id="auth-email"
                  type="email"
                  className="input"
                  required
                  value={authEmail}
                  onChange={(e) => setAuthEmail(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="auth-password">Password</label>
                <input
                  id="auth-password"
                  type="password"
                  className="input"
                  required
                  minLength={6}
                  value={authPassword}
                  onChange={(e) => setAuthPassword(e.target.value)}
                />
              </div>

              {authError && (
                <div className="alert alert-error">
                  <span>{authError}</span>
                </div>
              )}

              <button
                type="submit"
                className="btn btn-primary"
                style={{ width: '100%', marginTop: 6 }}
                disabled={authBusy}
              >
                {authBusy ? 'Please wait...' : authModal === 'login' ? 'Sign in' : 'Sign up'}
              </button>
            </form>

            <p style={{ margin: '12px 0 0', fontSize: '0.82rem', color: 'var(--text-muted)', textAlign: 'center' }}>
              {authModal === 'login' ? (
                <>
                  New here?{' '}
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setAuthError(null);
                      setAuthModal('signup');
                    }}
                  >
                    Create account
                  </button>
                </>
              ) : (
                <>
                  Already have an account?{' '}
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setAuthError(null);
                      setAuthModal('login');
                    }}
                  >
                    Sign in
                  </button>
                </>
              )}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
