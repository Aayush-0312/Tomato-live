import { useState } from 'react';
import { X, LogIn, UserPlus } from 'lucide-react';
import { apiRequest } from '../lib/api.js';

export default function AuthModal({ isOpen, onClose, onAuthenticated, onLog }) {
  const [mode, setMode] = useState('login');
  const [role, setRole] = useState('customer');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!isOpen) return null;

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const path = mode === 'login' ? '/api/auth/login' : '/api/auth/register';
      const body =
        mode === 'login'
          ? { email, password }
          : { name, email, password, role };
      const { data } = await apiRequest(path, {
        method: 'POST',
        body,
        onLog,
      });
      onAuthenticated(data);
      setName('');
      setEmail('');
      setPassword('');
      onClose();
    } catch (err) {
      setError(`${err.code}: ${err.message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-[2px]">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
          <div className="flex items-center gap-2">
            {mode === 'login' ? (
              <LogIn className="h-5 w-5 text-tomato-500" />
            ) : (
              <UserPlus className="h-5 w-5 text-tomato-500" />
            )}
            <h2 className="text-base font-bold text-slate-900">
              {mode === 'login' ? 'Sign In to Account' : 'Create Regular Account'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
            aria-label="Close modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex gap-1 border-b border-slate-100 bg-slate-50 px-5 pt-3">
          <button
            type="button"
            onClick={() => {
              setMode('login');
              setError('');
            }}
            className={`rounded-t-lg px-4 py-2 text-xs font-semibold transition ${
              mode === 'login'
                ? 'border border-b-0 border-slate-200 bg-white text-tomato-600'
                : 'text-slate-500 hover:text-slate-800'
            }`}
          >
            Login
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('register');
              setError('');
            }}
            className={`rounded-t-lg px-4 py-2 text-xs font-semibold transition ${
              mode === 'register'
                ? 'border border-b-0 border-slate-200 bg-white text-tomato-600'
                : 'text-slate-500 hover:text-slate-800'
            }`}
          >
            Register
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-5">
          {mode === 'register' && (
            <>
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  Full Name
                </label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Asha Verma"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-tomato-500 focus:outline-none focus:ring-2 focus:ring-tomato-100"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  Role
                </label>
                <select
                  value={role}
                  onChange={(e) => setRole(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-tomato-500 focus:outline-none focus:ring-2 focus:ring-tomato-100"
                >
                  <option value="customer">Customer</option>
                  <option value="restaurant">Restaurant</option>
                  <option value="rider">Rider</option>
                </select>
              </div>
            </>
          )}

          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-700">
              Email Address
            </label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-tomato-500 focus:outline-none focus:ring-2 focus:ring-tomato-100"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-700">
              Password
            </label>
            <input
              type="password"
              required
              minLength={mode === 'register' ? 6 : 1}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={mode === 'register' ? 'Minimum 6 characters' : 'Your password'}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-tomato-500 focus:outline-none focus:ring-2 focus:ring-tomato-100"
            />
          </div>

          {error && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-lg bg-tomato-500 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-tomato-600 disabled:opacity-60"
          >
            {busy ? 'Submitting…' : mode === 'login' ? 'Sign In' : 'Create Account'}
          </button>

          <p className="text-center text-[11px] text-slate-500">
            Tip: For instant multi-role testing, use{' '}
            <span className="font-semibold text-slate-700">Start Demo Actors</span> in the top bar.
          </p>
        </form>
      </div>
    </div>
  );
}
