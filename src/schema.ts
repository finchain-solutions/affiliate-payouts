export const SCHEMA = /* sql */ `
create table if not exists organizations (
  id uuid primary key, name text not null,
  kyb_status text not null default 'pending' check (kyb_status in ('pending', 'approved', 'rejected')),
  partner_customer text, partner_wallet text,
  min_payout bigint not null, max_payout bigint not null, max_batch bigint not null, daily_limit bigint not null,
  paused_reason text, created_at timestamptz not null
);
create table if not exists users (
  id uuid primary key, org_id uuid not null references organizations, email text not null unique, name text not null,
  roles text[] not null check (roles <@ array['operator', 'approver', 'accountant', 'admin'] and cardinality(roles) > 0),
  password_hash text, totp_secret text, login_step int not null default 0, approve_step int not null default 0,
  failures int not null default 0, locked_until timestamptz, disabled boolean not null default false
);
create table if not exists sessions (
  token_hash text primary key, user_id uuid not null references users, expires_at timestamptz not null
);
create table if not exists api_tokens (
  id uuid primary key, token_hash text not null unique, org_id uuid not null references organizations,
  name text not null, created_at timestamptz not null, revoked boolean not null default false
);
-- One-time and time-limited links. Only the hash is stored.
create table if not exists links (
  token_hash text primary key, kind text not null check (kind in ('setup', 'wallet_form', 'wallet_confirm')),
  subject uuid not null, expires_at timestamptz not null, used_at timestamptz
);
create table if not exists recipients (
  id uuid primary key, org_id uuid not null references organizations, external_id text not null,
  name text not null, email text not null, country text not null, created_at timestamptz not null,
  unique (org_id, external_id)
);
-- Rows are never edited into another address: the table is the history of changes.
create table if not exists wallets (
  id uuid primary key, recipient_id uuid not null references recipients, network text not null, address text not null,
  created_at timestamptz not null, active_from timestamptz, rejected_at timestamptz
);
create index if not exists wallets_recipient on wallets (recipient_id);
create index if not exists wallets_address on wallets (address);
create table if not exists batches (
  id uuid primary key, org_id uuid not null references organizations, name text not null,
  status text not null default 'draft' check (status in ('draft', 'submitted', 'approved', 'cancelled')),
  editors uuid[] not null default '{}', source text not null, content_hash text,
  submitted_by uuid references users, approved_by uuid references users, approved_at timestamptz,
  return_note text, created_at timestamptz not null,
  check (approved_by is null or not (approved_by = any (editors)))
);
create table if not exists payouts (
  id uuid primary key, org_id uuid not null references organizations, batch_id uuid not null references batches,
  recipient_id uuid not null references recipients, reference text not null, note text not null default '',
  amount bigint not null check (amount > 0), fee bigint not null check (fee >= 0),
  wallet_id uuid references wallets, network text, address text,
  status text not null default 'draft', issues jsonb not null default '[]', released jsonb,
  partner_id text unique, attempts int not null default 0, first_sent_at timestamptz, next_attempt_at timestamptz,
  tx_hash text, last_error text, created_at timestamptz not null, updated_at timestamptz not null,
  check (status in ('draft', 'cancelled') or address is not null)
);
-- The rule everything else rests on: one accrual can have only one live or paid payout.
create unique index if not exists payouts_once on payouts (org_id, reference) where status not in ('returned', 'failed', 'cancelled');
create index if not exists payouts_batch on payouts (batch_id);
create index if not exists payouts_work on payouts (org_id, status, next_attempt_at);

create or replace function guard_payout() returns trigger language plpgsql as $$
begin
  if old.status <> 'draft' and (new.amount, new.fee, new.address, new.network, new.reference, new.recipient_id, new.batch_id)
     is distinct from (old.amount, old.fee, old.address, old.network, old.reference, old.recipient_id, old.batch_id) then
    raise exception 'an approved payout cannot be edited';
  end if;
  if old.status in ('paid', 'returned', 'failed', 'cancelled') and new.status <> old.status then
    raise exception 'payout % is final', old.status;
  end if;
  return new;
end $$;
create or replace trigger payouts_guard before update on payouts for each row execute function guard_payout();

create table if not exists journal (
  id uuid primary key, org_id uuid not null references organizations, at timestamptz not null,
  kind text not null check (kind in ('deposit', 'accrue', 'send', 'settle', 'refund', 'write_off')),
  payout_id uuid references payouts, reference text not null
);
create unique index if not exists journal_once on journal (payout_id, kind) where payout_id is not null;
create unique index if not exists journal_deposit_once on journal (org_id, reference) where kind = 'deposit';
create table if not exists postings (
  journal_id uuid not null references journal, account text not null
    check (account in ('funding', 'partner', 'in_transit', 'owed', 'commissions', 'fees')),
  amount bigint not null check (amount <> 0), primary key (journal_id, account)
);
create table if not exists audit (
  id int generated always as identity primary key, org_id uuid not null references organizations, at timestamptz not null,
  actor text not null, action text not null, subject text not null, data jsonb not null default '{}'
);
create or replace function append_only() returns trigger language plpgsql as $$
begin raise exception '% is append-only', tg_table_name; end $$;
create or replace trigger journal_append_only before update or delete on journal for each row execute function append_only();
create or replace trigger postings_append_only before update or delete on postings for each row execute function append_only();
create or replace trigger audit_append_only before update or delete on audit for each row execute function append_only();

create or replace function balanced() returns trigger language plpgsql as $$
begin
  if (select sum(amount) from postings where journal_id = new.journal_id) <> 0 then raise exception 'unbalanced journal entry'; end if;
  return null;
end $$;
do $$ begin
  if not exists (select 1 from pg_trigger where tgname = 'postings_balanced') then
    create constraint trigger postings_balanced after insert on postings deferrable initially deferred for each row execute function balanced();
  end if;
end $$;

create table if not exists partner_events (
  id text primary key, received_at timestamptz not null, object_id text not null, raw text not null,
  processed_at timestamptz, result text
);
create table if not exists reconciliations (
  id uuid primary key, org_id uuid not null references organizations, at timestamptz not null, ok boolean not null,
  ledger_balance bigint not null, partner_balance bigint not null, issues jsonb not null
);
create table if not exists emails (
  id uuid primary key, recipient text not null, subject text not null, body text not null,
  created_at timestamptz not null, sent_at timestamptz, attempts int not null default 0
);
`
