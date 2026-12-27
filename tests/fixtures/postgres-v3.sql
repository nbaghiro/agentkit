CREATE SCHEMA fixture_v3;
CREATE TABLE fixture_v3.sdk_data (
    workspace text NOT NULL,
    actor text NOT NULL,
    key text NOT NULL,
    value jsonb NOT NULL
);
CREATE TABLE fixture_v3.sdk_events (
    run uuid NOT NULL,
    seq integer NOT NULL,
    data jsonb NOT NULL
);
CREATE TABLE fixture_v3.sdk_instances (
    id text NOT NULL,
    at bigint NOT NULL
);
CREATE TABLE fixture_v3.sdk_locks (
    key text NOT NULL,
    ticket bigint NOT NULL,
    expires timestamp with time zone NOT NULL
);
CREATE SEQUENCE fixture_v3.sdk_locks_ticket_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE fixture_v3.sdk_locks_ticket_seq OWNED BY fixture_v3.sdk_locks.ticket;
CREATE TABLE fixture_v3.sdk_memories (
    workspace text NOT NULL,
    bucket text NOT NULL,
    id text NOT NULL,
    seq bigint NOT NULL,
    per text NOT NULL,
    owner text NOT NULL,
    author text NOT NULL,
    body text NOT NULL,
    importance double precision NOT NULL,
    updated text NOT NULL
);
CREATE SEQUENCE fixture_v3.sdk_memories_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE fixture_v3.sdk_memories_seq_seq OWNED BY fixture_v3.sdk_memories.seq;
CREATE TABLE fixture_v3.sdk_messages (
    workspace text NOT NULL,
    owner text NOT NULL,
    thread text NOT NULL,
    id text NOT NULL,
    seq bigint NOT NULL,
    role text NOT NULL,
    author text NOT NULL,
    body text NOT NULL,
    run text,
    at text NOT NULL
);
CREATE SEQUENCE fixture_v3.sdk_messages_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE fixture_v3.sdk_messages_seq_seq OWNED BY fixture_v3.sdk_messages.seq;
CREATE TABLE fixture_v3.sdk_migrations (
    version integer NOT NULL,
    name text NOT NULL,
    applied timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE fixture_v3.sdk_notices (
    id text NOT NULL,
    workspace text NOT NULL,
    actor text NOT NULL,
    app text NOT NULL,
    data jsonb NOT NULL,
    created timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_at timestamp with time zone DEFAULT '-infinity'::timestamp with time zone NOT NULL,
    error text,
    dead boolean DEFAULT false NOT NULL
);
CREATE TABLE fixture_v3.sdk_outbox (
    run uuid NOT NULL,
    seq integer NOT NULL,
    created timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_at timestamp with time zone DEFAULT '-infinity'::timestamp with time zone NOT NULL,
    error text,
    dead boolean DEFAULT false NOT NULL
);
CREATE TABLE fixture_v3.sdk_runs (
    id uuid NOT NULL,
    workspace text NOT NULL,
    actor text NOT NULL,
    agent text NOT NULL,
    thread text,
    created timestamp with time zone NOT NULL,
    status text NOT NULL,
    result jsonb,
    usage jsonb NOT NULL,
    cost double precision NOT NULL,
    meta jsonb NOT NULL,
    version integer NOT NULL,
    record jsonb NOT NULL
);
CREATE TABLE fixture_v3.sdk_threads (
    workspace text NOT NULL,
    owner text NOT NULL,
    id text NOT NULL,
    seq bigint NOT NULL,
    audience text NOT NULL,
    participants text[] DEFAULT '{}'::text[] NOT NULL,
    holder text,
    handed_off text
);
CREATE SEQUENCE fixture_v3.sdk_threads_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE fixture_v3.sdk_threads_seq_seq OWNED BY fixture_v3.sdk_threads.seq;
CREATE TABLE fixture_v3.sdk_waits (
    id uuid NOT NULL,
    run uuid NOT NULL,
    workspace text NOT NULL,
    pos integer NOT NULL,
    data jsonb NOT NULL
);
ALTER TABLE ONLY fixture_v3.sdk_locks ALTER COLUMN ticket SET DEFAULT nextval('fixture_v3.sdk_locks_ticket_seq'::regclass);
ALTER TABLE ONLY fixture_v3.sdk_memories ALTER COLUMN seq SET DEFAULT nextval('fixture_v3.sdk_memories_seq_seq'::regclass);
ALTER TABLE ONLY fixture_v3.sdk_messages ALTER COLUMN seq SET DEFAULT nextval('fixture_v3.sdk_messages_seq_seq'::regclass);
ALTER TABLE ONLY fixture_v3.sdk_threads ALTER COLUMN seq SET DEFAULT nextval('fixture_v3.sdk_threads_seq_seq'::regclass);
INSERT INTO fixture_v3.sdk_events VALUES ('c4c717f3-8dac-4eaa-aec2-aa156f3c1946', 1, '{"at": "2026-12-26T16:07:44.152Z", "run": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946", "seq": 1, "type": "start", "agent": "orders", "model": "scripted"}');
INSERT INTO fixture_v3.sdk_events VALUES ('c4c717f3-8dac-4eaa-aec2-aa156f3c1946', 2, '{"at": "2026-12-26T16:07:44.157Z", "ms": 1, "run": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946", "seq": 2, "cost": 0, "stop": "tool_use", "type": "step", "agent": "orders", "model": "scripted", "usage": {"input": 1, "output": 1}}');
INSERT INTO fixture_v3.sdk_events VALUES ('c4c717f3-8dac-4eaa-aec2-aa156f3c1946', 3, '{"at": "2026-12-26T16:07:44.160Z", "run": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946", "seq": 3, "name": "notify", "type": "call", "agent": "orders", "input": {"order": 42}, "callId": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946:1:send"}');
INSERT INTO fixture_v3.sdk_events VALUES ('c4c717f3-8dac-4eaa-aec2-aa156f3c1946', 4, '{"at": "2026-12-26T16:07:44.161Z", "run": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946", "seq": 4, "name": "notify", "type": "check", "agent": "orders", "stage": "beforeTool", "decision": "ask"}');
INSERT INTO fixture_v3.sdk_events VALUES ('c4c717f3-8dac-4eaa-aec2-aa156f3c1946', 5, '{"at": "2026-12-26T16:07:44.161Z", "run": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946", "seq": 5, "type": "wait", "wait": {"id": "c9fde437-474e-45a3-b6f4-48d6124a82d8", "run": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946", "kind": "approval", "tool": "notify", "input": {"order": 42}, "callId": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946:1:send", "effect": "send", "status": "open", "askedBy": "maya", "expires": "2099-01-01T00:00:00.000Z", "workspace": "shop"}, "agent": "orders"}');
INSERT INTO fixture_v3.sdk_events VALUES ('875bfa8d-479f-4018-9d2f-c46548d57410', 1, '{"at": "2026-12-26T16:07:44.171Z", "run": "875bfa8d-479f-4018-9d2f-c46548d57410", "seq": 1, "type": "start", "agent": "orders", "model": "scripted"}');
INSERT INTO fixture_v3.sdk_events VALUES ('875bfa8d-479f-4018-9d2f-c46548d57410', 2, '{"at": "2026-12-26T16:07:44.174Z", "ms": 0, "run": "875bfa8d-479f-4018-9d2f-c46548d57410", "seq": 2, "cost": 0, "stop": "tool_use", "type": "step", "agent": "orders", "model": "scripted", "usage": {"input": 1, "output": 1}}');
INSERT INTO fixture_v3.sdk_memories VALUES ('shop', 'maya', 'e5871fde-d21d-4120-b228-96d88fa8fe19', 1, 'user', 'maya', 'maya', 'Deliver after noon', 0.5, '2026-12-26T16:07:44.128Z');
INSERT INTO fixture_v3.sdk_messages VALUES ('shop', 'maya', 'order-42', 'c4c717f3-8dac-4eaa-aec2-aa156f3c1946:in', 1, 'user', 'maya', 'Send the update on order 42', 'c4c717f3-8dac-4eaa-aec2-aa156f3c1946', '2026-12-26T16:07:44.137Z');
INSERT INTO fixture_v3.sdk_messages VALUES ('shop', 'maya', 'order-43', '875bfa8d-479f-4018-9d2f-c46548d57410:in', 2, 'user', 'maya', 'Read order 43', '875bfa8d-479f-4018-9d2f-c46548d57410', '2026-12-26T16:07:44.165Z');
INSERT INTO fixture_v3.sdk_migrations VALUES (1, 'tables for runs, events, waits, threads, messages, memories, locks', '2026-12-26 16:07:44.094056+00');
INSERT INTO fixture_v3.sdk_migrations VALUES (2, 'settled waits and the delivery outbox', '2026-12-26 16:07:44.094056+00');
INSERT INTO fixture_v3.sdk_migrations VALUES (3, 'delivery attempts, backoff, dead entries and channel notices', '2026-12-26 16:07:44.094056+00');
INSERT INTO fixture_v3.sdk_runs VALUES ('c4c717f3-8dac-4eaa-aec2-aa156f3c1946', 'shop', 'maya', 'orders', 'order-42', '2026-12-26 16:07:44.137+00', 'waiting', '{"cost": 0, "text": "", "usage": {"input": 1, "output": 1, "cacheRead": 0, "cacheWrite": 0}, "waits": [{"id": "c9fde437-474e-45a3-b6f4-48d6124a82d8", "run": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946", "kind": "approval", "tool": "notify", "input": {"order": 42}, "callId": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946:1:send", "effect": "send", "status": "open", "askedBy": "maya", "expires": "2099-01-01T00:00:00.000Z", "workspace": "shop"}], "status": "waiting"}', '{"input": 1, "output": 1, "cacheRead": 0, "cacheWrite": 0}', 0, '{"owner": "warehouse#8b3708f9-2265-4412-b846-b43cc12f6b20"}', 4, '{"id": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946", "seq": 5, "agent": "orders", "input": "Send the update on order 42", "owner": "warehouse#8b3708f9-2265-4412-b846-b43cc12f6b20", "scope": {"user": "maya", "workspace": "shop"}, "state": {"cost": 0, "model": 0, "steps": 1, "usage": {"input": 1, "output": 1, "cacheRead": 0, "cacheWrite": 0}, "pending": [{"id": "send", "name": "notify", "type": "tool_use", "input": {"order": 42}}], "results": [], "messages": [{"role": "user", "content": [{"text": "Send the update on order 42", "type": "text"}]}, {"role": "assistant", "content": [{"id": "send", "name": "notify", "type": "tool_use", "input": {"order": 42}}]}]}, "waits": [{"id": "c9fde437-474e-45a3-b6f4-48d6124a82d8", "run": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946", "kind": "approval", "tool": "notify", "input": {"order": 42}, "callId": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946:1:send", "effect": "send", "status": "open", "askedBy": "maya", "expires": "2099-01-01T00:00:00.000Z", "workspace": "shop"}], "follow": false, "result": {"cost": 0, "text": "", "usage": {"input": 1, "output": 1, "cacheRead": 0, "cacheWrite": 0}, "waits": [{"id": "c9fde437-474e-45a3-b6f4-48d6124a82d8", "run": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946", "kind": "approval", "tool": "notify", "input": {"order": 42}, "callId": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946:1:send", "effect": "send", "status": "open", "askedBy": "maya", "expires": "2099-01-01T00:00:00.000Z", "workspace": "shop"}], "status": "waiting"}, "system": "Update customers", "thread": "order-42", "created": "2026-12-26T16:07:44.137Z", "version": 4, "audience": "private"}');
INSERT INTO fixture_v3.sdk_runs VALUES ('875bfa8d-479f-4018-9d2f-c46548d57410', 'shop', 'maya', 'orders', 'order-43', '2026-12-26 16:07:44.165+00', 'running', NULL, '{"input": 0, "output": 0}', 0, '{"owner": "warehouse#8b3708f9-2265-4412-b846-b43cc12f6b20"}', 3, '{"id": "875bfa8d-479f-4018-9d2f-c46548d57410", "seq": 2, "agent": "orders", "input": "Read order 43", "owner": "warehouse#8b3708f9-2265-4412-b846-b43cc12f6b20", "scope": {"user": "maya", "workspace": "shop"}, "state": {"cost": 0, "model": 0, "steps": 0, "usage": {"input": 0, "output": 0}, "pending": [], "results": [], "messages": [{"role": "user", "content": [{"text": "Read order 43", "type": "text"}]}]}, "waits": [], "follow": false, "system": "Update customers", "thread": "order-43", "created": "2026-12-26T16:07:44.165Z", "version": 3, "audience": "private", "checkpoint": {"cost": 0, "type": "modelDone", "response": {"cost": 0, "stop": "tool_use", "type": "done", "usage": {"input": 1, "output": 1}, "content": [{"id": "read", "name": "lookup", "type": "tool_use", "input": {"order": 43}}]}}}');
INSERT INTO fixture_v3.sdk_threads VALUES ('shop', 'maya', 'order-42', 1, 'private', '{maya}', NULL, NULL);
INSERT INTO fixture_v3.sdk_threads VALUES ('shop', 'maya', 'order-43', 2, 'private', '{maya}', NULL, NULL);
INSERT INTO fixture_v3.sdk_waits VALUES ('c9fde437-474e-45a3-b6f4-48d6124a82d8', 'c4c717f3-8dac-4eaa-aec2-aa156f3c1946', 'shop', 0, '{"id": "c9fde437-474e-45a3-b6f4-48d6124a82d8", "run": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946", "kind": "approval", "tool": "notify", "input": {"order": 42}, "callId": "c4c717f3-8dac-4eaa-aec2-aa156f3c1946:1:send", "effect": "send", "status": "open", "askedBy": "maya", "expires": "2099-01-01T00:00:00.000Z", "workspace": "shop"}');
SELECT pg_catalog.setval('fixture_v3.sdk_locks_ticket_seq', 2, true);
SELECT pg_catalog.setval('fixture_v3.sdk_memories_seq_seq', 1, true);
SELECT pg_catalog.setval('fixture_v3.sdk_messages_seq_seq', 2, true);
SELECT pg_catalog.setval('fixture_v3.sdk_threads_seq_seq', 2, true);
ALTER TABLE ONLY fixture_v3.sdk_data
    ADD CONSTRAINT sdk_data_pkey PRIMARY KEY (workspace, actor, key);
ALTER TABLE ONLY fixture_v3.sdk_events
    ADD CONSTRAINT sdk_events_pkey PRIMARY KEY (run, seq);
ALTER TABLE ONLY fixture_v3.sdk_instances
    ADD CONSTRAINT sdk_instances_pkey PRIMARY KEY (id);
ALTER TABLE ONLY fixture_v3.sdk_locks
    ADD CONSTRAINT sdk_locks_pkey PRIMARY KEY (key, ticket);
ALTER TABLE ONLY fixture_v3.sdk_memories
    ADD CONSTRAINT sdk_memories_pkey PRIMARY KEY (workspace, bucket, id);
ALTER TABLE ONLY fixture_v3.sdk_messages
    ADD CONSTRAINT sdk_messages_pkey PRIMARY KEY (workspace, owner, thread, id);
ALTER TABLE ONLY fixture_v3.sdk_migrations
    ADD CONSTRAINT sdk_migrations_pkey PRIMARY KEY (version);
ALTER TABLE ONLY fixture_v3.sdk_notices
    ADD CONSTRAINT sdk_notices_pkey PRIMARY KEY (id);
ALTER TABLE ONLY fixture_v3.sdk_outbox
    ADD CONSTRAINT sdk_outbox_pkey PRIMARY KEY (run, seq);
ALTER TABLE ONLY fixture_v3.sdk_runs
    ADD CONSTRAINT sdk_runs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY fixture_v3.sdk_threads
    ADD CONSTRAINT sdk_threads_pkey PRIMARY KEY (workspace, owner, id);
ALTER TABLE ONLY fixture_v3.sdk_waits
    ADD CONSTRAINT sdk_waits_pkey PRIMARY KEY (id);
CREATE INDEX sdk_memories_author ON fixture_v3.sdk_memories USING btree (workspace, author) WHERE (bucket = ''::text);
CREATE INDEX sdk_messages_author ON fixture_v3.sdk_messages USING btree (workspace, author) WHERE (owner = ''::text);
CREATE INDEX sdk_messages_order ON fixture_v3.sdk_messages USING btree (workspace, owner, thread, seq);
CREATE INDEX sdk_notices_actor ON fixture_v3.sdk_notices USING btree (workspace, actor);
CREATE INDEX sdk_outbox_due ON fixture_v3.sdk_outbox USING btree (run, seq) WHERE (NOT dead);
CREATE INDEX sdk_runs_actor ON fixture_v3.sdk_runs USING btree (workspace, actor, created DESC, id DESC);
CREATE INDEX sdk_runs_thread ON fixture_v3.sdk_runs USING btree (workspace, thread, created DESC, id DESC) WHERE (thread IS NOT NULL);
CREATE INDEX sdk_runs_unfinished ON fixture_v3.sdk_runs USING btree (created) WHERE (status = ANY (ARRAY['running'::text, 'waiting'::text]));
CREATE INDEX sdk_runs_workspace ON fixture_v3.sdk_runs USING btree (workspace, created DESC, id DESC);
CREATE INDEX sdk_waits_open ON fixture_v3.sdk_waits USING btree (workspace) WHERE ((data ->> 'status'::text) = 'open'::text);
CREATE INDEX sdk_waits_run ON fixture_v3.sdk_waits USING btree (run);
CREATE INDEX sdk_waits_workspace ON fixture_v3.sdk_waits USING btree (workspace);
ALTER TABLE ONLY fixture_v3.sdk_events
    ADD CONSTRAINT sdk_events_run_fkey FOREIGN KEY (run) REFERENCES fixture_v3.sdk_runs(id) ON DELETE CASCADE;
ALTER TABLE ONLY fixture_v3.sdk_outbox
    ADD CONSTRAINT sdk_outbox_run_fkey FOREIGN KEY (run) REFERENCES fixture_v3.sdk_runs(id) ON DELETE CASCADE;
ALTER TABLE ONLY fixture_v3.sdk_waits
    ADD CONSTRAINT sdk_waits_run_fkey FOREIGN KEY (run) REFERENCES fixture_v3.sdk_runs(id) ON DELETE CASCADE;
