'use client';

import { useState } from 'react';
import { Lock, User, ArrowRight, Loader2, ShieldCheck } from 'lucide-react';

const getErrorMessage = (error: unknown): string => {
    if (error instanceof Error) return error.message;
    return String(error);
};

export default function LoginPage() {
    const [step, setStep] = useState<'login' | '2fa'>('login');
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [code, setCode] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState('');
    const [debugInfo, setDebugInfo] = useState('');

    const handleLogin = async (e: React.FormEvent) => {
        e.preventDefault();
        setIsLoading(true);
        setError('');
        setDebugInfo('');

        try {
            const res = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, password }),
            });

            const data = await res.json();

            if (res.ok) {
                // Authentication is now handled via httpOnly cookies only
                // No credentials stored in localStorage for security

                if (data.requiresTwoFactorAuth) {
                    setStep('2fa');
                } else {
                    // Full page reload to reinitialize FriendsProvider; router.push would keep its stale state.
                    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
                    window.location.href = '/';
                }
            } else if (res.status === 401 && data.requiresTwoFactorAuth) {
                setStep('2fa');
            } else {
                setError(`Login failed: ${res.status}`);
                // Show full response data for debugging
                setDebugInfo(JSON.stringify(data, null, 2));
            }
        } catch (err: unknown) {
            setError('An error occurred during login request.');
            setDebugInfo(getErrorMessage(err));
        } finally {
            setIsLoading(false);
        }
    };

    const handleVerify = async (e: React.FormEvent) => {
        e.preventDefault();
        setIsLoading(true);
        setError('');
        setDebugInfo('');

        try {
            const res = await fetch('/api/auth/verify', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code }),
            });

            const data = await res.json();

            if (res.ok) {
                // Full page reload to reinitialize FriendsProvider; router.push would keep its stale state.
                // eslint-disable-next-line @next/next/no-location-assign-relative-destination
                window.location.href = '/';
            } else {
                setError(data.error || 'Verification failed');
                if (data.details) {
                    setDebugInfo(JSON.stringify(data.details, null, 2));
                }
            }
        } catch (err: unknown) {
            setError('An error occurred during verification.');
            setDebugInfo(getErrorMessage(err));
        } finally {
            setIsLoading(false);
        }
    };

    const handleTest = async () => {
        setIsLoading(true);
        setDebugInfo('Testing connection to VRChat API...');
        try {
            const res = await fetch('/api/auth/login', { method: 'GET' });
            const data = await res.json();
            setDebugInfo('Connection Result:\n' + JSON.stringify(data, null, 2));
        } catch (error: unknown) {
            setDebugInfo('Test Failed: ' + getErrorMessage(error));
        } finally {
            setIsLoading(false);
        }
    };

    return (
        <div className="min-h-[70vh] flex items-center justify-center">
            <div className="w-full max-w-md border border-[var(--line)] p-8 md:p-10">
                <p className="kicker">Account</p>
                <h1 className="font-display text-4xl mt-3">
                    VRC Social
                </h1>
                <p className="text-sm text-[var(--muted)] mt-3">
                    {step === 'login' ? 'Sign in with your VRChat account' : 'Enter 2-Factor Authentication Code'}
                </p>

                {step === 'login' ? (
                    <form onSubmit={handleLogin} className="space-y-6 mt-8">
                        <div className="space-y-2">
                            <label className="text-xs font-bold text-slate-400 uppercase ml-1">Username</label>
                            <div className="relative">
                                <User className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-slate-500" />
                                <input
                                    type="text"
                                    value={username}
                                    onChange={(e) => setUsername(e.target.value)}
                                    className="ink-field pl-10 pr-4 py-3"
                                    placeholder="VRChat Username"
                                    required
                                />
                            </div>
                        </div>

                        <div className="space-y-2">
                            <label className="text-xs font-bold text-slate-400 uppercase ml-1">Password</label>
                            <div className="relative">
                                <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-slate-500" />
                                <input
                                    type="password"
                                    value={password}
                                    onChange={(e) => setPassword(e.target.value)}
                                    className="ink-field pl-10 pr-4 py-3"
                                    placeholder="••••••••"
                                    required
                                />
                            </div>
                        </div>

                        {error && (
                            <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-red-400 text-sm">
                                <p className="font-bold text-center mb-1">{error}</p>
                            </div>
                        )}

                        {debugInfo && (
                            <div className="p-3 rounded-lg bg-black/30 border border-white/10 text-slate-300 text-xs overflow-x-auto whitespace-pre-wrap max-h-40">
                                {debugInfo}
                            </div>
                        )}

                        <button
                            type="submit"
                            disabled={isLoading}
                            className="paper-btn w-full"
                        >
                            {isLoading ? <Loader2 className="w-5 h-5 animate-spin" /> : <>Next <ArrowRight className="w-5 h-5" /></>}
                        </button>

                        <div className="text-center pt-2">
                            <button type="button" onClick={handleTest} className="text-xs tracking-wide text-[var(--faint)] hover:text-[var(--hover)]">
                                Test API Connection
                            </button>
                        </div>
                    </form>
                ) : (

                    <form onSubmit={handleVerify} className="space-y-6 mt-8">
                        <div className="space-y-2">
                            <label className="text-xs font-bold text-slate-400 uppercase ml-1">Authentication Code</label>
                            <div className="relative">
                                <ShieldCheck className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-slate-500" />
                                <input
                                    type="text"
                                    inputMode="numeric"
                                    pattern="[0-9]*"
                                    autoComplete="one-time-code"
                                    value={code}
                                    onChange={(e) => {
                                        // Convert full-width numbers to half-width, then filter non-numeric
                                        const halfWidth = e.target.value.replace(/[０-９]/g, (s) => 
                                            String.fromCharCode(s.charCodeAt(0) - 0xFEE0)
                                        );
                                        const numericValue = halfWidth.replace(/[^0-9]/g, '');
                                        setCode(numericValue);
                                    }}
                                    className="ink-field pl-10 pr-4 py-3 tracking-widest text-center text-lg"
                                    style={{ imeMode: 'disabled' }}
                                    placeholder="000000"
                                    maxLength={6}
                                    required
                                />
                            </div>
                            <p className="text-xs text-slate-500 text-center mt-2">
                                Check your authenticator app or email.
                            </p>
                        </div>

                        {error && (
                            <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-red-400 text-sm">
                                <p className="font-bold text-center mb-1">{error}</p>
                                {debugInfo && (
                                    <pre className="text-[10px] bg-black/20 p-2 rounded overflow-x-auto whitespace-pre-wrap mt-2">
                                        {debugInfo}
                                    </pre>
                                )}
                            </div>
                        )}

                        <button
                            type="submit"
                            disabled={isLoading}
                            className="paper-btn w-full"
                        >
                            {isLoading ? <Loader2 className="w-5 h-5 animate-spin" /> : <>Verify & Login <ArrowRight className="w-5 h-5" /></>}
                        </button>

                        <button
                            type="button"
                            onClick={() => setStep('login')}
                            className="w-full text-xs text-slate-500 hover:text-white transition-colors mt-2"
                        >
                            Cancel and go back
                        </button>
                    </form>
                )}
            </div>
        </div>
    );
}
