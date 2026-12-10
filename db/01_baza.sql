-- =====================================================================
-- ЕКРАНИ — етап 1: база данни (ЧЕРНОВА, още не е приложена)
-- Всичко е с префикс ekran_, до таблиците на графика, без да ги пипа.
-- =====================================================================

-- ---------- 1. Обекти и хора ("вратичката" за продажба по-късно) ----------

create table public.ekran_organizations (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (length(name) between 1 and 120),
  created_at timestamptz not null default now()
);

create table public.ekran_members (
  organization_id uuid not null references public.ekran_organizations(id) on delete cascade,
  user_id         uuid not null references auth.users(id) on delete cascade,
  role            text not null default 'editor' check (role in ('owner', 'editor')),
  created_at      timestamptz not null default now(),
  primary key (organization_id, user_id)
);
create index ekran_members_user_idx on public.ekran_members(user_id);

-- Проверка "този потребител член ли е на този обект" (ползва се в защитата)
create function public.ekran_is_member(org uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.ekran_members m
    where m.organization_id = org and m.user_id = (select auth.uid())
  );
$$;

-- ---------- 2. Съдържание ----------

create table public.ekran_media (
  id                 uuid primary key default gen_random_uuid(),
  organization_id    uuid not null references public.ekran_organizations(id) on delete cascade,
  kind               text not null check (kind in ('image', 'video', 'pdf', 'youtube', 'web', 'qr', 'google_reviews')),
  title              text not null check (length(title) between 1 and 200),
  storage_path       text,          -- снимка или видео в хранилището
  url                text,          -- YouTube, уеб страница, линк за QR
  pages              jsonb,         -- PDF: снимките на страниците, по ред
  default_duration_s int not null default 10 check (default_duration_s between 1 and 3600),
  settings           jsonb not null default '{}'::jsonb,
  created_by         uuid default auth.uid() references auth.users(id) on delete set null,
  created_at         timestamptz not null default now()
);
create index ekran_media_org_idx on public.ekran_media(organization_id);

create table public.ekran_playlists (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.ekran_organizations(id) on delete cascade,
  name            text not null check (length(name) between 1 and 120),
  created_at      timestamptz not null default now()
);
create index ekran_playlists_org_idx on public.ekran_playlists(organization_id);

create table public.ekran_playlist_items (
  id          uuid primary key default gen_random_uuid(),
  playlist_id uuid not null references public.ekran_playlists(id) on delete cascade,
  media_id    uuid not null references public.ekran_media(id) on delete cascade,
  position    int  not null,
  duration_s  int  check (duration_s between 1 and 3600),  -- празно = колкото е зададено за файла
  created_at  timestamptz not null default now()
);
create index ekran_playlist_items_pl_idx on public.ekran_playlist_items(playlist_id, position);
create index ekran_playlist_items_media_idx on public.ekran_playlist_items(media_id);

-- ---------- 3. Екрани и сдвояване ----------

create table public.ekran_screens (
  id                uuid primary key default gen_random_uuid(),
  organization_id   uuid not null references public.ekran_organizations(id) on delete cascade,
  name              text not null default 'Нов екран' check (length(name) between 1 and 120),
  location          text,
  playlist_id       uuid references public.ekran_playlists(id) on delete set null,
  device_token_hash bytea not null unique,   -- пази се само отпечатък, не самият ключ на телевизора
  last_seen_at      timestamptz,
  created_at        timestamptz not null default now()
);
create index ekran_screens_org_idx on public.ekran_screens(organization_id);
create index ekran_screens_playlist_idx on public.ekran_screens(playlist_id);

-- Временни кодове: телевизорът показва 6 цифри, вие ги въвеждате в таблото.
-- Никой не чете тази таблица директно, само през функциите по-долу.
create table public.ekran_pairing_codes (
  code              text primary key,
  claim_secret_hash bytea not null unique,
  expires_at        timestamptz not null,
  screen_id         uuid references public.ekran_screens(id) on delete cascade,
  device_token      text,           -- живее секунди: телевизорът го взима и редът се изтрива
  created_at        timestamptz not null default now()
);

-- ---------- 4. Защита (RLS): всеки вижда само своя обект ----------

alter table public.ekran_organizations  enable row level security;
alter table public.ekran_members        enable row level security;
alter table public.ekran_media          enable row level security;
alter table public.ekran_playlists      enable row level security;
alter table public.ekran_playlist_items enable row level security;
alter table public.ekran_screens        enable row level security;
alter table public.ekran_pairing_codes  enable row level security;

-- Анонимни (телевизорът) нямат достъп до таблиците, само до 3-те функции за плеъра.
revoke all on public.ekran_organizations, public.ekran_members, public.ekran_media,
              public.ekran_playlists, public.ekran_playlist_items, public.ekran_screens,
              public.ekran_pairing_codes
  from anon, authenticated;

grant select                         on public.ekran_organizations  to authenticated;
grant select                         on public.ekran_members        to authenticated;
grant select, insert, update, delete on public.ekran_media          to authenticated;
grant select, insert, update, delete on public.ekran_playlists      to authenticated;
grant select, insert, update, delete on public.ekran_playlist_items to authenticated;
grant select, delete                 on public.ekran_screens        to authenticated;
grant update (name, location, playlist_id) on public.ekran_screens  to authenticated;

create policy "членовете виждат обекта си" on public.ekran_organizations
  for select to authenticated using (public.ekran_is_member(id));

create policy "членовете виждат колегите си" on public.ekran_members
  for select to authenticated using (public.ekran_is_member(organization_id));

create policy "съдържание на обекта" on public.ekran_media
  for all to authenticated
  using (public.ekran_is_member(organization_id))
  with check (public.ekran_is_member(organization_id));

create policy "плейлисти на обекта" on public.ekran_playlists
  for all to authenticated
  using (public.ekran_is_member(organization_id))
  with check (public.ekran_is_member(organization_id));

create policy "елементи в плейлисти на обекта" on public.ekran_playlist_items
  for all to authenticated
  using (exists (
    select 1 from public.ekran_playlists p
    where p.id = playlist_id and public.ekran_is_member(p.organization_id)))
  with check (exists (
    select 1 from public.ekran_playlists p
    join public.ekran_media m on m.id = media_id and m.organization_id = p.organization_id
    where p.id = playlist_id and public.ekran_is_member(p.organization_id)));

create policy "екраните на обекта: виждане" on public.ekran_screens
  for select to authenticated using (public.ekran_is_member(organization_id));

create policy "екраните на обекта: промяна" on public.ekran_screens
  for update to authenticated
  using (public.ekran_is_member(organization_id))
  with check (
    public.ekran_is_member(organization_id)
    and (playlist_id is null or exists (
      select 1 from public.ekran_playlists p
      where p.id = playlist_id and p.organization_id = ekran_screens.organization_id)));

create policy "екраните на обекта: изтриване" on public.ekran_screens
  for delete to authenticated using (public.ekran_is_member(organization_id));

-- ekran_pairing_codes: без правила = никой не я чете директно.

-- ---------- 5. Функции за сдвояване и плеъра ----------

-- (Телевизор) Дай ми нов 6-цифрен код.
create function public.ekran_pairing_start()
returns table (code text, claim_secret text)
language plpgsql security definer set search_path = ''
as $$
declare
  v_code   text;
  v_secret text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  v_try    int  := 0;
begin
  delete from public.ekran_pairing_codes where expires_at < now() - interval '1 hour';
  loop
    v_code := lpad(floor(random() * 1000000)::int::text, 6, '0');
    begin
      insert into public.ekran_pairing_codes (code, claim_secret_hash, expires_at)
      values (v_code, sha256(convert_to(v_secret, 'UTF8')), now() + interval '10 minutes');
      exit;
    exception when unique_violation then
      v_try := v_try + 1;
      if v_try > 20 then raise exception 'Няма свободен код, опитайте пак'; end if;
    end;
  end loop;
  return query select v_code, v_secret;
end;
$$;

-- (Табло) Въведох кода от телевизора — създай екран в моя обект.
create function public.ekran_pairing_claim(p_code text, p_organization_id uuid, p_name text default 'Нов екран')
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_screen uuid;
  v_token  text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
begin
  if (select auth.uid()) is null or not public.ekran_is_member(p_organization_id) then
    raise exception 'Нямате достъп до този обект';
  end if;

  perform 1 from public.ekran_pairing_codes
   where code = trim(p_code) and expires_at > now() and screen_id is null
   for update;
  if not found then
    raise exception 'Кодът е грешен или е изтекъл';
  end if;

  insert into public.ekran_screens (organization_id, name, device_token_hash)
  values (p_organization_id, coalesce(nullif(trim(p_name), ''), 'Нов екран'), sha256(convert_to(v_token, 'UTF8')))
  returning id into v_screen;

  update public.ekran_pairing_codes
     set screen_id = v_screen, device_token = v_token
   where code = trim(p_code);

  return v_screen;
end;
$$;

-- (Телевизор) Сдвоен ли съм вече? Ако да — взимам ключа си веднъж.
create function public.ekran_pairing_poll(p_claim_secret text)
returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_token text;
begin
  delete from public.ekran_pairing_codes
   where claim_secret_hash = sha256(convert_to(p_claim_secret, 'UTF8'))
     and device_token is not null
  returning device_token into v_token;
  return v_token;  -- празно = още не е сдвоен
end;
$$;

-- (Телевизор) Какво да въртя сега? Отбелязва и че екранът е онлайн.
create function public.ekran_player_content(p_device_token text)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_id       uuid;
  v_name     text;
  v_playlist uuid;
begin
  update public.ekran_screens
     set last_seen_at = now()
   where device_token_hash = sha256(convert_to(p_device_token, 'UTF8'))
  returning id, name, playlist_id into v_id, v_name, v_playlist;

  if v_id is null then
    return null;  -- екранът е изтрит → плеърът се връща към сдвояване
  end if;

  return jsonb_build_object(
    'screen', jsonb_build_object('id', v_id, 'name', v_name),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', i.id,
               'kind', m.kind,
               'title', m.title,
               'storage_path', m.storage_path,
               'url', m.url,
               'pages', m.pages,
               'settings', m.settings,
               'duration_s', coalesce(i.duration_s, m.default_duration_s))
             order by i.position)
        from public.ekran_playlist_items i
        join public.ekran_media m on m.id = i.media_id
       where i.playlist_id = v_playlist
    ), '[]'::jsonb)
  );
end;
$$;

-- Кой какво може да вика
revoke execute on function public.ekran_is_member(uuid)                   from public, anon;
revoke execute on function public.ekran_pairing_claim(text, uuid, text)   from public, anon;
revoke execute on function public.ekran_pairing_start()                   from public;
revoke execute on function public.ekran_pairing_poll(text)                from public;
revoke execute on function public.ekran_player_content(text)              from public;

grant execute on function public.ekran_is_member(uuid)                 to authenticated;
grant execute on function public.ekran_pairing_claim(text, uuid, text) to authenticated;
grant execute on function public.ekran_pairing_start()                 to anon, authenticated;
grant execute on function public.ekran_pairing_poll(text)              to anon, authenticated;
grant execute on function public.ekran_player_content(text)            to anon, authenticated;

-- ---------- 6. Хранилище за файловете ----------
-- Публично четене (адресите не могат да се отгатнат), качване само от членове.
-- Път: <id на обекта>/<случайно име>.<разширение>

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('ekran-media', 'ekran-media', true, 52428800,
        array['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/webm', 'application/pdf']);

create policy "ekran: членовете виждат файловете си" on storage.objects
  for select to authenticated
  using (bucket_id = 'ekran-media' and (storage.foldername(name))[1] in (
    select m.organization_id::text from public.ekran_members m where m.user_id = (select auth.uid())));

create policy "ekran: членовете качват" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'ekran-media' and (storage.foldername(name))[1] in (
    select m.organization_id::text from public.ekran_members m where m.user_id = (select auth.uid())));

create policy "ekran: членовете сменят" on storage.objects
  for update to authenticated
  using (bucket_id = 'ekran-media' and (storage.foldername(name))[1] in (
    select m.organization_id::text from public.ekran_members m where m.user_id = (select auth.uid())));

create policy "ekran: членовете трият" on storage.objects
  for delete to authenticated
  using (bucket_id = 'ekran-media' and (storage.foldername(name))[1] in (
    select m.organization_id::text from public.ekran_members m where m.user_id = (select auth.uid())));
