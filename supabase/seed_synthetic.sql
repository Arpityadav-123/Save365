-- Save365 Synthetic Local/Dev Seed (OPTIONAL — DO NOT run against production data)
-- Replace <YOUR_TEST_USER_UUID> with a test user created in Supabase Auth.
-- Uses synthetic amounts matching the local Demo Mode dataset.

/*
DO $$
DECLARE
  v_uid UUID := '<YOUR_TEST_USER_UUID>'::UUID;
  v_today DATE := (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE;
BEGIN
  INSERT INTO public.profiles (user_id, display_name, email, challenge_start_date, preferred_mode)
  VALUES (v_uid, 'Arpit', 'arpit.demo@example.com', v_today - 7, 'sequential')
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.challenge_deposits (user_id, amount, deposit_date, source, idempotency_key, note)
  VALUES
    (v_uid, 1,   v_today - 7, 'website', 'seed-1',   'Day 1 kickoff'),
    (v_uid, 2,   v_today - 6, 'email',   'seed-2',   'Morning reply: Done'),
    (v_uid, 3,   v_today - 5, 'website', 'seed-3',   'Quick morning deposit'),
    (v_uid, 15,  v_today - 4, 'email',   'seed-15',  'Aaj 15 rupaye save kiye'),
    (v_uid, 12,  v_today - 3, 'email',   'seed-12',  'Saved 12 and 35 today'),
    (v_uid, 35,  v_today - 3, 'email',   'seed-35',  'Saved 12 and 35 today'),
    (v_uid, 23,  v_today - 2, 'email',   'seed-23',  'Today savings 23 rs.'),
    (v_uid, 50,  v_today - 2, 'website', 'seed-50',  'Bonus deposit'),
    (v_uid, 48,  v_today - 1, 'website', 'seed-48',  'Evening deposit'),
    (v_uid, 100, v_today - 1, 'website', 'seed-100', 'Weekend top-up'),
    (v_uid, 20,  v_today,     'website', 'seed-20',  'Synthetic demo entry')
  ON CONFLICT (user_id, amount) DO NOTHING;
END $$;
*/
