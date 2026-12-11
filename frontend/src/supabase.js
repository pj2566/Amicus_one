import { createClient } from '@supabase/supabase-js';

// Auth goes through our backend (/sb/auth/v1), not *.supabase.co directly: some Indian ISPs
// block supabase.co, which made login fail with "Failed to fetch".
const SUPABASE_URL = process.env.REACT_APP_SUPABASE_URL || 'https://lexora-backend-ztrkilmp5q-el.a.run.app/sb';

export const supabase = createClient(
  SUPABASE_URL,
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImtwaWxrY3BmamtseHdjYmNpY3BjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzgxMzA1OTQsImV4cCI6MjA5MzcwNjU5NH0.bqdvTB1bhrfE4gaN0v0C05-eMyIt_A9ty1a5UpJm3os',
  // Keep the storage key of the direct URL so people who are already signed in stay signed in
  { auth: { storageKey: 'sb-kpilkcpfjklxwcbcicpc-auth-token' } }
);
