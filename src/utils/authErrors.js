export function signInErrorMessage(error) {
  if (error?.status === 402) {
    return 'Veri servisinin kullanım kotası aşıldığı için giriş geçici olarak kapalı. Yönetici Supabase kullanımını kontrol etmeli.';
  }
  if (error?.status === 429) return 'Çok fazla giriş denemesi yapıldı. Biraz bekleyip yeniden deneyin.';
  if (error?.code === 'invalid_credentials') return 'Kullanıcı adı veya parola hatalı.';
  if (error?.code === 'email_not_confirmed') return 'Hesap henüz doğrulanmamış. Yöneticinizle iletişime geçin.';
  if (error?.code === 'user_banned') return 'Hesabın erişimi kısıtlanmış. Yöneticinizle iletişime geçin.';
  return 'Giriş servisine ulaşılamadı veya giriş tamamlanamadı. Lütfen yeniden deneyin.';
}
