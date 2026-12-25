BEGIN;
SELECT plan(27);

DELETE FROM public.agent_turns;
DELETE FROM public.agent_chats;

INSERT INTO auth.users (id, instance_id, aud, role, email)
VALUES
  ('aaaaaaaa-1111-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'chat-a@test.local'),
  ('bbbbbbbb-1111-0000-0000-00000000000b', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'chat-b@test.local'),
  ('cccccccc-1111-0000-0000-00000000000c', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'chat-c@test.local');

\set A '''aaaaaaaa-1111-0000-0000-00000000000a'''
\set B '''bbbbbbbb-1111-0000-0000-00000000000b'''
\set C '''cccccccc-1111-0000-0000-00000000000c'''
\set IP1 '''1111111111111111111111111111111111111111111111111111111111111111'''
\set IP2 '''2222222222222222222222222222222222222222222222222222222222222222'''
\set IP3 '''3333333333333333333333333333333333333333333333333333333333333333'''

CREATE FUNCTION pg_temp.chat(uid text, ip text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.start_agent_chat(uid::uuid, ip);
$$;
CREATE FUNCTION pg_temp.turn(uid text, chat jsonb, ip text) RETURNS text LANGUAGE sql AS $$
  SELECT public.start_agent_turn(uid::uuid, (chat->>'chat_id')::uuid, ip)->>'decision';
$$;

-- ===== permisos: solo service_role =====
SELECT ok(NOT has_function_privilege('authenticated', 'public.start_agent_chat(uuid,text)', 'EXECUTE')
       AND NOT has_function_privilege('anon', 'public.start_agent_chat(uuid,text)', 'EXECUTE'),
  'nadie abre chats sin pasar por la función (y su Turnstile)');
SELECT ok(NOT has_function_privilege('authenticated', 'public.start_agent_turn(uuid,uuid,text)', 'EXECUTE')
       AND NOT has_function_privilege('anon', 'public.start_agent_turn(uuid,uuid,text)', 'EXECUTE'),
  'nadie gasta turnos sin pasar por la función');
SELECT ok(has_function_privilege('service_role', 'public.start_agent_turn(uuid,uuid,text)', 'EXECUTE'), 'service_role sí');
SELECT is(to_regprocedure('public.start_agent_turn()'), NULL, 'la cuota anterior de authenticated ya no existe');
SELECT ok(NOT has_table_privilege('authenticated', 'public.agent_chats', 'SELECT')
       AND NOT has_table_privilege('authenticated', 'public.agent_chats', 'INSERT'),
  'authenticated no lee ni escribe chats');
SELECT throws_ok($$SELECT public.start_agent_chat('aaaaaaaa-1111-0000-0000-00000000000a', '10.0.0.1')$$,
  '22023', NULL, 'la IP en claro no se acepta: solo su hash');

-- ===== chats por persona y por IP =====
CREATE TEMP TABLE t_chat AS SELECT pg_temp.chat(:A, :IP1) AS c;
SELECT is((SELECT c->>'decision' FROM t_chat), 'ok', 'el primer chat se abre');
SELECT ok((SELECT c->>'chat_id' FROM t_chat) IS NOT NULL, 'y devuelve su id');
SELECT pg_temp.chat(:A, :IP1) FROM generate_series(1, 4);
SELECT is(pg_temp.chat(:A, :IP2)->>'decision', 'too-many-chats', 'el chat 6 de una persona en 24 h se rechaza');
SELECT pg_temp.chat(:B, :IP1) FROM generate_series(1, 5);
SELECT is(pg_temp.chat(:C, :IP1)->>'decision', 'too-many-chats', 'el chat 11 de una IP se rechaza, aunque sea otra persona');
UPDATE public.agent_chats SET created_at = now() - interval '25 hours' WHERE user_id = :A::uuid AND id <> (SELECT (c->>'chat_id')::uuid FROM t_chat);
SELECT is(pg_temp.chat(:A, :IP2)->>'decision', 'ok', 'los chats de hace más de 24 h no cuentan');

-- ===== un chat no se abre si no podría responder =====
INSERT INTO public.agent_turns (user_id, ip_hash, created_at)
SELECT :B::uuid, '4444444444444444444444444444444444444444444444444444444444444444', now() - interval '1 hour' FROM generate_series(1, 40);
SELECT is(pg_temp.chat(:C, '4444444444444444444444444444444444444444444444444444444444444444')->>'decision', 'ip-limited',
  'con los turnos de la IP agotados no se abre (ni se gasta) un chat');
SELECT is((SELECT count(*)::int FROM public.agent_chats WHERE ip_hash = '4444444444444444444444444444444444444444444444444444444444444444'), 0, 'y no queda ningún chat abierto');
DELETE FROM public.agent_turns WHERE ip_hash = '4444444444444444444444444444444444444444444444444444444444444444';

-- ===== turnos =====
SELECT is(pg_temp.turn(:A, (SELECT c FROM t_chat), :IP2), 'ok', 'un turno en un chat propio pasa');
SELECT is((SELECT ip_hash FROM public.agent_turns ORDER BY created_at DESC LIMIT 1), :IP2, 'el turno guarda el hash de la IP, no la IP');
SELECT is(pg_temp.turn(:B, (SELECT c FROM t_chat), :IP2), 'chat-not-found', 'el chat de otra persona no sirve');
SELECT is(public.start_agent_turn(:A::uuid, gen_random_uuid(), :IP2)->>'decision', 'chat-not-found', 'un chat inventado tampoco');

UPDATE public.agent_chats SET turns = 15 WHERE id = (SELECT (c->>'chat_id')::uuid FROM t_chat);
SELECT is(pg_temp.turn(:A, (SELECT c FROM t_chat), :IP2), 'chat-full', 'el turno 16 de un chat pide empezar otro');
UPDATE public.agent_chats SET turns = 0 WHERE id = (SELECT (c->>'chat_id')::uuid FROM t_chat);

INSERT INTO public.agent_turns (user_id, created_at) SELECT :A::uuid, now() - interval '1 hour' FROM generate_series(1, 19);
SELECT is(pg_temp.turn(:A, (SELECT c FROM t_chat), :IP2), 'rate-limited', 'al pasar de 20 turnos de la persona en 24 h se corta');

CREATE TEMP TABLE t_chat_c AS SELECT pg_temp.chat(:C, :IP3) AS c;
INSERT INTO public.agent_turns (user_id, ip_hash, created_at) SELECT :B::uuid, :IP3, now() - interval '1 hour' FROM generate_series(1, 40);
SELECT is(pg_temp.turn(:C, (SELECT c FROM t_chat_c), :IP3), 'ip-limited', 'el turno 41 de una IP se corta aunque la persona sea nueva');

UPDATE public.agent_chats SET created_at = now() - interval '25 hours' WHERE id = (SELECT (c->>'chat_id')::uuid FROM t_chat_c);
SELECT is(pg_temp.turn(:C, (SELECT c FROM t_chat_c), :IP2), 'chat-not-found', 'un chat de hace más de 24 h ya no admite turnos');

CREATE TEMP TABLE t_chat_b AS SELECT pg_temp.chat(:C, :IP2) AS c;
INSERT INTO public.agent_turns (user_id, created_at) SELECT :C::uuid, date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' FROM generate_series(1, 300);
SELECT is(pg_temp.turn(:C, (SELECT c FROM t_chat_b), :IP2), 'daily-cap', 'el tope diario global corta a todo el mundo');
SELECT is(pg_temp.chat(:C, :IP2)->>'decision', 'daily-cap', 'con el tope global agotado tampoco se abren chats');

-- ===== retención =====
DELETE FROM public.agent_turns;
INSERT INTO public.agent_turns (user_id, created_at, user_message)
VALUES (:A::uuid, now() - interval '31 days', 'viejo'), (:A::uuid, now() - interval '29 days', 'reciente');
UPDATE public.agent_chats SET created_at = now() - interval '31 days' WHERE user_id = :B::uuid;
SELECT public.purge_agent_data();
SELECT is((SELECT array_agg(user_message) FROM public.agent_turns), ARRAY['reciente'], 'la purga borra los turnos de más de 30 días y conserva el resto');
SELECT is((SELECT count(*)::int FROM public.agent_chats WHERE user_id = :B::uuid), 0, 'y los chats de más de 30 días');
SELECT ok((SELECT count(*) FROM public.agent_chats WHERE user_id = :A::uuid) > 0, 'los chats recientes siguen');
SELECT is((SELECT schedule FROM cron.job WHERE jobname = 'agent-retention'), '13 3 * * *', 'la purga corre cada día');

SELECT * FROM finish();
ROLLBACK;
