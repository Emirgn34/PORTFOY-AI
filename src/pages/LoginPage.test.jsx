import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import LoginPage from './LoginPage.jsx';
import { signIn } from '../services/auth.js';

vi.mock('../services/auth.js', () => ({ signIn: vi.fn() }));

beforeEach(() => vi.resetAllMocks());

function submitLogin() {
  render(<LoginPage />);
  fireEvent.change(screen.getByLabelText('Kullanıcı Adı'), { target: { value: 'example' } });
  fireEvent.change(screen.getByLabelText('Parola'), { target: { value: 'test-password' } });
  fireEvent.click(screen.getByRole('button', { name: 'Giriş Yap' }));
}

it('shows the quota restriction instead of blaming the password and permits retry', async () => {
  signIn.mockResolvedValue({ error: { status: 402 } });
  submitLogin();
  expect(await screen.findByText(/kullanım kotası aşıldığı/)).toBeInTheDocument();
  expect(screen.queryByText('Kullanıcı adı veya parola hatalı.')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Giriş Yap' })).toBeEnabled();
});

it('distinguishes actual invalid credentials', async () => {
  signIn.mockResolvedValue({ error: { code: 'invalid_credentials', status: 400 } });
  submitLogin();
  expect(await screen.findByText('Kullanıcı adı veya parola hatalı.')).toBeInTheDocument();
});

it('recovers the submit button after a thrown network error', async () => {
  signIn.mockRejectedValue(new TypeError('Failed to fetch'));
  submitLogin();
  expect(await screen.findByText(/Giriş servisine ulaşılamadı/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Giriş Yap' })).toBeEnabled();
});

it('passes credentials unchanged and leaves successful authentication to the auth context', async () => {
  signIn.mockResolvedValue({ error: null });
  submitLogin();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Giriş Yap' })).toBeEnabled());
  expect(signIn).toHaveBeenCalledWith('example', 'test-password');
  expect(screen.queryByText(/hatalı|ulaşılamadı|kotası aşıldığı/)).not.toBeInTheDocument();
});
