-- =====================================================================
-- ЕКРАНИ — сцени: екранът се дели на зони, всяка със свое съдържание.
-- Пипа само таблиците ekran_*. Графикът не се засяга.
-- =====================================================================

-- ---------- Настройки на обекта (лого) ----------

alter table public.ekran_organizations
  add column settings jsonb not null default '{}'::jsonb;

create function public.ekran_is_owner(org uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.ekran_members m
    where m.organization_id = org and m.user_id = (select auth.uid()) and m.role = 'owner'
  );
$$;
revoke execute on function public.ekran_is_owner(uuid) from public, anon;
grant execute on function public.ekran_is_owner(uuid) to authenticated;

grant update (settings) on public.ekran_organizations to authenticated;
create policy "собственикът сменя настройките" on public.ekran_organizations
  for update to authenticated
  using (public.ekran_is_owner(id))
  with check (public.ekran_is_owner(id));

-- ---------- Сцени ----------

create table public.ekran_scenes (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.ekran_organizations(id) on delete cascade,
  name            text not null check (length(name) between 1 and 120),
  layout          text not null check (layout in ('split', 'main_side', 'main_bar')),
  created_at      timestamptz not null default now()
);
create index ekran_scenes_org_idx on public.ekran_scenes(organization_id);

-- Зони: left/right (две половини), main/side_top/side_bottom (основно + колона), main/bar (основно + лента)
create table public.ekran_scene_zones (
  id          uuid primary key default gen_random_uuid(),
  scene_id    uuid not null references public.ekran_scenes(id) on delete cascade,
  zone        text not null check (zone in ('left', 'right', 'main', 'side_top', 'side_bottom', 'bar')),
  kind        text not null default 'empty' check (kind in ('playlist', 'clock', 'text', 'logo', 'empty')),
  playlist_id uuid references public.ekran_playlists(id) on delete set null,
  text        text check (text is null or length(text) <= 500),
  settings    jsonb not null default '{}'::jsonb,   -- лента: {"clock": true, "logo": true}
  unique (scene_id, zone)
);
create index ekran_scene_zones_playlist_idx on public.ekran_scene_zones(playlist_id);

alter table public.ekran_screens
  add column scene_id uuid references public.ekran_scenes(id) on delete set null;
create index ekran_screens_scene_idx on public.ekran_screens(scene_id);
grant update (scene_id) on public.ekran_screens to authenticated;

-- ---------- Защита ----------

alter table public.ekran_scenes      enable row level security;
alter table public.ekran_scene_zones enable row level security;
revoke all on public.ekran_scenes, public.ekran_scene_zones from anon, authenticated;
grant select, insert, update, delete on public.ekran_scenes      to authenticated;
grant select, insert, update, delete on public.ekran_scene_zones to authenticated;

create policy "сцени на обекта" on public.ekran_scenes
  for all to authenticated
  using (public.ekran_is_member(organization_id))
  with check (public.ekran_is_member(organization_id));

create policy "зони на сцени на обекта" on public.ekran_scene_zones
  for all to authenticated
  using (exists (
    select 1 from public.ekran_scenes s
    where s.id = scene_id and public.ekran_is_member(s.organization_id)))
  with check (exists (
    select 1 from public.ekran_scenes s
    where s.id = scene_id and public.ekran_is_member(s.organization_id)
      and (playlist_id is null or exists (
        select 1 from public.ekran_playlists p
        where p.id = playlist_id and p.organization_id = s.organization_id))));

-- Екранът може да сочи само сцена и плейлист от своя обект.
drop policy "екраните на обекта: промяна" on public.ekran_screens;
create policy "екраните на обекта: промяна" on public.ekran_screens
  for update to authenticated
  using (public.ekran_is_member(organization_id))
  with check (
    public.ekran_is_member(organization_id)
    and (playlist_id is null or exists (
      select 1 from public.ekran_playlists p
      where p.id = playlist_id and p.organization_id = ekran_screens.organization_id))
    and (scene_id is null or exists (
      select 1 from public.ekran_scenes s
      where s.id = scene_id and s.organization_id = ekran_screens.organization_id)));

-- ---------- Плеърът: сцена или плейлист ----------

create function public.ekran_playlist_json(p_playlist uuid)
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', i.id,
           'kind', m.kind,
           'title', m.title,
           'storage_path', m.storage_path,
           'url', m.url,
           'pages', m.pages,
           'settings', m.settings,
           'duration_s', coalesce(i.duration_s, m.default_duration_s))
         order by i.position), '[]'::jsonb)
    from public.ekran_playlist_items i
    join public.ekran_media m on m.id = i.media_id
   where i.playlist_id = p_playlist;
$$;
revoke execute on function public.ekran_playlist_json(uuid) from public, anon, authenticated;

create or replace function public.ekran_player_content(p_device_token text)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_id       uuid;
  v_name     text;
  v_org      uuid;
  v_playlist uuid;
  v_scene    uuid;
  v_scene_js jsonb := null;
  v_org_js   jsonb;
begin
  update public.ekran_screens
     set last_seen_at = now()
   where device_token_hash = sha256(convert_to(p_device_token, 'UTF8'))
  returning id, name, organization_id, playlist_id, scene_id
       into v_id, v_name, v_org, v_playlist, v_scene;

  if v_id is null then
    return null;  -- екранът е изтрит → плеърът се връща към сдвояване
  end if;

  select jsonb_build_object('name', o.name, 'logo_path', o.settings->>'logo_path')
    into v_org_js
    from public.ekran_organizations o where o.id = v_org;

  if v_scene is not null then
    select jsonb_build_object(
             'id', s.id,
             'layout', s.layout,
             'zones', coalesce((
               select jsonb_agg(jsonb_build_object(
                        'zone', z.zone,
                        'kind', z.kind,
                        'text', z.text,
                        'settings', z.settings,
                        'items', case when z.kind = 'playlist' and z.playlist_id is not null
                                      then public.ekran_playlist_json(z.playlist_id) else '[]'::jsonb end))
                 from public.ekran_scene_zones z where z.scene_id = s.id), '[]'::jsonb))
      into v_scene_js
      from public.ekran_scenes s
     where s.id = v_scene and s.organization_id = v_org;
  end if;

  return jsonb_build_object(
    'v', 2,
    'min_player', 2,
    'screen', jsonb_build_object('id', v_id, 'name', v_name),
    'org', v_org_js,
    'scene', v_scene_js,
    'items', case when v_scene_js is null and v_playlist is not null
                  then public.ekran_playlist_json(v_playlist) else '[]'::jsonb end
  );
end;
$$;
