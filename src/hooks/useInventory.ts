import { useCallback, useEffect, useRef, useState } from 'react';
import { compareBenchmarksNewestFirst } from '../lib/benchmarks';
import { PART_CATEGORY_META, type SpareAdjustment } from '../lib/parts';
import {
  getSafeHttpUrl,
  sanitizePartSpecLinks,
  sanitizeSpecLinks,
} from '../lib/specLinks';
import {
  evaluateRigGameCompatibility,
  parseSteamPcRequirements,
} from '../lib/steamCompatibility';
import { isSupabaseConfigured, supabase } from '../lib/supabase';
import type {
  Benchmark,
  BuildGameCompatibility,
  CatalogPart,
  CatalogPartCategory,
  CompatibilityStatus,
  Computer,
  ComputerPartLinkSlot,
  ComputerWithRelations,
  Cooler,
  Cpu,
  Gpu,
  GpuCard,
  Motherboard,
  PartSpecLinkEntry,
  PartSpecLinksMap,
  PcCase,
  Psu,
  RamKit,
  SpareTableName,
  SpecLinkItem,
  SteamGame,
  SteamRequirementsStatus,
  StorageDriveModel,
  WifiCard,
} from '../types/database';

export interface DriveDraft {
  id?: number;
  storage_drive_model_id: number | null;
  capacity_gb: number | null;
  form_factor: string | null;
  brand: string | null;
  model: string | null;
  model_number: string | null;
  nand_type: string | null;
  read_mb_s: number | null;
  write_mb_s: number | null;
  is_primary: boolean;
  spec_url: string | null;
  spec_links: SpecLinkItem[];
}

export type ComputerUpsertPayload = Omit<
  Computer,
  'id' | 'created_at' | 'updated_at'
>;

export interface SteamGameOverridePatch {
  min_directx: string | null;
  rec_directx: string | null;
  min_vram_gb: number | null;
  rec_vram_gb: number | null;
  min_ram_gb: number | null;
  rec_ram_gb: number | null;
  storage_gb: number | null;
  override_notes: string | null;
}

async function fetchAllRows<T>(
  fetchPage: (
    from: number,
    to: number,
  ) => PromiseLike<{ data: T[] | null; error: unknown }>,
): Promise<T[]> {
  const pageSize = 1000;
  const all: T[] = [];
  let from = 0;

  while (true) {
    const { data, error } = await fetchPage(from, from + pageSize - 1);
    if (error) throw error;
    const rows = data ?? [];
    all.push(...rows);
    if (rows.length < pageSize) break;
    from += pageSize;
  }

  return all;
}

function normalizeLinksEntity<
  T extends { spec_url: string | null; spec_links: SpecLinkItem[] },
>(item: T): T {
  return {
    ...item,
    spec_url: getSafeHttpUrl(item.spec_url),
    spec_links: sanitizeSpecLinks(item.spec_links),
  };
}

function normalizeGpuCard(card: GpuCard): GpuCard {
  return {
    ...normalizeLinksEntity(card),
    gpu: card.gpu ? normalizeLinksEntity(card.gpu) : null,
  };
}

function upsertSorted<T extends { id: number }>(
  list: T[],
  item: T,
  compare: (a: T, b: T) => number,
): T[] {
  const exists = list.some((entry) => entry.id === item.id);
  const next = exists
    ? list.map((entry) => (entry.id === item.id ? item : entry))
    : [...list, item];
  return next.sort(compare);
}

const compareBrandName = (
  a: { brand: string; name: string },
  b: { brand: string; name: string },
) => a.brand.localeCompare(b.brand) || a.name.localeCompare(b.name);

const compareBrandModel = (
  a: { brand: string | null; model: string },
  b: { brand: string | null; model: string },
) => (a.brand ?? '').localeCompare(b.brand ?? '') || a.model.localeCompare(b.model);

const compareRamKit = (a: RamKit, b: RamKit) =>
  (b.capacity_gb ?? -1) - (a.capacity_gb ?? -1) || a.model.localeCompare(b.model);

const comparePsu = (a: Psu, b: Psu) =>
  a.brand.localeCompare(b.brand) || (b.wattage ?? -1) - (a.wattage ?? -1);

function formatSupabaseError(err: unknown, fallback: string): string {
  if (!err || typeof err !== 'object') {
    return err instanceof Error ? err.message : fallback;
  }
  const rec = err as { code?: unknown; message?: unknown; details?: unknown };
  const code = typeof rec.code === 'string' ? rec.code : '';
  const msg = typeof rec.message === 'string' ? rec.message : fallback;
  if (
    code === '42P01' ||
    code === '42703' ||
    code === 'PGRST200' ||
    code === 'PGRST205'
  ) {
    return `Database schema is missing Phase 3 parts inventory tables/columns (${code}). Run supabase/migrations/0006_parts_inventory.sql in Supabase SQL Editor and retry.`;
  }
  return msg;
}

export function useInventory() {
  const [computers, setComputers] = useState<ComputerWithRelations[]>([]);
  const [cpus, setCpus] = useState<Cpu[]>([]);
  const [gpus, setGpus] = useState<Gpu[]>([]);
  const [gpuCards, setGpuCards] = useState<GpuCard[]>([]);
  const [motherboards, setMotherboards] = useState<Motherboard[]>([]);
  const [ramKits, setRamKits] = useState<RamKit[]>([]);
  const [storageDriveModels, setStorageDriveModels] = useState<
    StorageDriveModel[]
  >([]);
  const [psus, setPsus] = useState<Psu[]>([]);
  const [cases, setCases] = useState<PcCase[]>([]);
  const [coolers, setCoolers] = useState<Cooler[]>([]);
  const [wifiCards, setWifiCards] = useState<WifiCard[]>([]);
  const [steamGames, setSteamGames] = useState<SteamGame[]>([]);
  const [compatibilityRows, setCompatibilityRows] = useState<
    BuildGameCompatibility[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const hasLoadedRef = useRef(false);

  const refresh = useCallback(async (options?: { showLoader?: boolean }) => {
    if (!isSupabaseConfigured) {
      setError(
        'Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY environment variables.',
      );
      setLoading(false);
      return;
    }

    if (options?.showLoader ?? !hasLoadedRef.current) {
      setLoading(true);
    }
    setError(null);

    try {
      const [
        compRes,
        cpuRes,
        gpuRes,
        gpuCardRes,
        mbRes,
        ramRes,
        driveModelRes,
        psuRes,
        caseRes,
        coolerRes,
        wifiRes,
      ] = await Promise.all([
        supabase
          .from('computers')
          .select(
            `
            *,
            cpu:cpus!computers_cpu_id_fkey(*),
            gpu:gpus!computers_gpu_id_fkey(*),
            gpu_card:gpu_cards!computers_gpu_card_id_fkey(*, gpu:gpus!gpu_cards_gpu_id_fkey(*)),
            igpu:gpus!computers_igpu_id_fkey(*),
            motherboard:motherboards!computers_motherboard_id_fkey(*),
            ram_kit:ram_kits!computers_ram_kit_id_fkey(*),
            psu:psus!computers_psu_id_fkey(*),
            pc_case:cases!computers_case_id_fkey(*),
            cooler:coolers!computers_cooler_id_fkey(*),
            wifi_card:wifi_cards!computers_wifi_card_id_fkey(*),
            storage_drives(*, storage_drive_model:storage_drive_models!storage_drives_storage_drive_model_id_fkey(*)),
            benchmarks(*)
          `,
          )
          .order('device_type', { ascending: true })
          .order('name', { ascending: true }),
        supabase
          .from('cpus')
          .select('*')
          .order('brand', { ascending: true })
          .order('name', { ascending: true }),
        supabase
          .from('gpus')
          .select('*')
          .order('brand', { ascending: true })
          .order('name', { ascending: true }),
        supabase
          .from('gpu_cards')
          .select('*, gpu:gpus!gpu_cards_gpu_id_fkey(*)')
          .order('brand', { ascending: true })
          .order('model', { ascending: true }),
        supabase
          .from('motherboards')
          .select('*')
          .order('brand', { ascending: true })
          .order('model', { ascending: true }),
        supabase
          .from('ram_kits')
          .select('*')
          .order('capacity_gb', { ascending: false })
          .order('model', { ascending: true }),
        supabase
          .from('storage_drive_models')
          .select('*')
          .order('brand', { ascending: true })
          .order('model', { ascending: true }),
        supabase
          .from('psus')
          .select('*')
          .order('brand', { ascending: true })
          .order('wattage', { ascending: false }),
        supabase
          .from('cases')
          .select('*')
          .order('brand', { ascending: true })
          .order('model', { ascending: true }),
        supabase
          .from('coolers')
          .select('*')
          .order('brand', { ascending: true })
          .order('model', { ascending: true }),
        supabase
          .from('wifi_cards')
          .select('*')
          .order('brand', { ascending: true })
          .order('model', { ascending: true }),
      ]);

      const firstErr =
        compRes.error ||
        cpuRes.error ||
        gpuRes.error ||
        gpuCardRes.error ||
        mbRes.error ||
        ramRes.error ||
        driveModelRes.error ||
        psuRes.error ||
        caseRes.error ||
        coolerRes.error ||
        wifiRes.error;
      if (firstErr) throw firstErr;

      const [allSteamGames, allCompatRows] = await Promise.all([
        fetchAllRows<SteamGame>((from, to) =>
          supabase
            .from('steam_library')
            .select('*')
            .order('playtime_minutes', { ascending: false })
            .order('title', { ascending: true })
            .range(from, to),
        ),
        fetchAllRows<BuildGameCompatibility>((from, to) =>
          supabase
            .from('build_game_compatibility')
            .select('*')
            .order('id', { ascending: true })
            .range(from, to),
        ),
      ]);

      const normalizedComputers = (
        (compRes.data ?? []) as ComputerWithRelations[]
      ).map((c) => ({
        ...c,
        part_spec_links: sanitizePartSpecLinks(c.part_spec_links),
        cpu: c.cpu ? normalizeLinksEntity(c.cpu) : null,
        gpu: c.gpu ? normalizeLinksEntity(c.gpu) : null,
        gpu_card: c.gpu_card
          ? {
              ...normalizeLinksEntity(c.gpu_card),
              gpu: c.gpu_card.gpu ? normalizeLinksEntity(c.gpu_card.gpu) : null,
            }
          : null,
        igpu: c.igpu ? normalizeLinksEntity(c.igpu) : null,
        motherboard: c.motherboard ? normalizeLinksEntity(c.motherboard) : null,
        ram_kit: c.ram_kit ? normalizeLinksEntity(c.ram_kit) : null,
        psu: c.psu ? normalizeLinksEntity(c.psu) : null,
        pc_case: c.pc_case ? normalizeLinksEntity(c.pc_case) : null,
        cooler: c.cooler ? normalizeLinksEntity(c.cooler) : null,
        wifi_card: c.wifi_card ? normalizeLinksEntity(c.wifi_card) : null,
        storage_drives: [...(c.storage_drives ?? [])]
          .map((d) => ({
            ...normalizeLinksEntity(d),
            storage_drive_model: d.storage_drive_model
              ? normalizeLinksEntity(d.storage_drive_model)
              : null,
          }))
          .sort((a, b) => Number(b.is_primary) - Number(a.is_primary)),
        benchmarks: [...(c.benchmarks ?? [])].sort(compareBenchmarksNewestFirst),
      }));

      setComputers(normalizedComputers);
      setCpus(((cpuRes.data ?? []) as Cpu[]).map(normalizeLinksEntity));
      setGpus(((gpuRes.data ?? []) as Gpu[]).map(normalizeLinksEntity));
      setGpuCards(
        ((gpuCardRes.data ?? []) as GpuCard[]).map(normalizeGpuCard),
      );
      setMotherboards(
        ((mbRes.data ?? []) as Motherboard[]).map(normalizeLinksEntity),
      );
      setRamKits(((ramRes.data ?? []) as RamKit[]).map(normalizeLinksEntity));
      setStorageDriveModels(
        ((driveModelRes.data ?? []) as StorageDriveModel[]).map(
          normalizeLinksEntity,
        ),
      );
      setPsus(((psuRes.data ?? []) as Psu[]).map(normalizeLinksEntity));
      setCases(((caseRes.data ?? []) as PcCase[]).map(normalizeLinksEntity));
      setCoolers(((coolerRes.data ?? []) as Cooler[]).map(normalizeLinksEntity));
      setWifiCards(
        ((wifiRes.data ?? []) as WifiCard[]).map(normalizeLinksEntity),
      );
      setSteamGames(allSteamGames);
      setCompatibilityRows(allCompatRows);
      hasLoadedRef.current = true;
    } catch (err) {
      setError(formatSupabaseError(err, 'Failed to load inventory.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const refreshSteamData = useCallback(async () => {
    const [allSteamGames, allCompatRows] = await Promise.all([
      fetchAllRows<SteamGame>((from, to) =>
        supabase
          .from('steam_library')
          .select('*')
          .order('playtime_minutes', { ascending: false })
          .order('title', { ascending: true })
          .range(from, to),
      ),
      fetchAllRows<BuildGameCompatibility>((from, to) =>
        supabase
          .from('build_game_compatibility')
          .select('*')
          .order('id', { ascending: true })
          .range(from, to),
      ),
    ]);
    setSteamGames(allSteamGames);
    setCompatibilityRows(allCompatRows);
  }, []);

  const evaluateAndPersistForComputer = useCallback(
    async (computerId: number) => {
      const [compRes, games] = await Promise.all([
        supabase
          .from('computers')
          .select(
            `
            *,
            cpu:cpus!computers_cpu_id_fkey(*),
            gpu:gpus!computers_gpu_id_fkey(*),
            gpu_card:gpu_cards!computers_gpu_card_id_fkey(*, gpu:gpus!gpu_cards_gpu_id_fkey(*)),
            igpu:gpus!computers_igpu_id_fkey(*),
            motherboard:motherboards!computers_motherboard_id_fkey(*),
            ram_kit:ram_kits!computers_ram_kit_id_fkey(*),
            psu:psus!computers_psu_id_fkey(*),
            pc_case:cases!computers_case_id_fkey(*),
            cooler:coolers!computers_cooler_id_fkey(*),
            wifi_card:wifi_cards!computers_wifi_card_id_fkey(*),
            storage_drives(*, storage_drive_model:storage_drive_models!storage_drives_storage_drive_model_id_fkey(*)),
            benchmarks(*)
          `,
          )
          .eq('id', computerId)
          .single(),
        fetchAllRows<SteamGame>((from, to) =>
          supabase
            .from('steam_library')
            .select('*')
            .order('app_id', { ascending: true })
            .range(from, to),
        ),
      ]);

      if (compRes.error) throw compRes.error;
      if (games.length === 0 || !compRes.data) return;

      const rig = compRes.data as unknown as ComputerWithRelations;
      const nowIso = new Date().toISOString();
      const rows: Array<{
        computer_id: number;
        steam_app_id: number;
        status: CompatibilityStatus;
        blocking_reason: string | null;
        evaluated_at: string;
      }> = games.map((game) => {
        const res = evaluateRigGameCompatibility(rig, game);
        return {
          computer_id: rig.id,
          steam_app_id: game.app_id,
          status: res.status,
          blocking_reason: res.blocking_reason,
          evaluated_at: nowIso,
        };
      });

      const chunkSize = 500;
      for (let i = 0; i < rows.length; i += chunkSize) {
        const { error: upsertErr } = await supabase
          .from('build_game_compatibility')
          .upsert(rows.slice(i, i + chunkSize), {
            onConflict: 'computer_id,steam_app_id',
          });
        if (upsertErr) throw upsertErr;
      }
    },
    [],
  );

  const saveComputer = useCallback(
    async (
      payload: ComputerUpsertPayload,
      drives: DriveDraft[],
      existingId?: number,
      spareAdjustments?: SpareAdjustment[],
    ): Promise<number> => {
      let computerId = existingId;
      if (existingId) {
        const { error: updErr } = await supabase
          .from('computers')
          .update(payload)
          .eq('id', existingId);
        if (updErr) throw updErr;
      } else {
        const { data, error: insErr } = await supabase
          .from('computers')
          .insert(payload)
          .select('id')
          .single();
        if (insErr) throw insErr;
        computerId = data.id as number;
      }

      if (computerId) {
        const { error: delErr } = await supabase
          .from('storage_drives')
          .delete()
          .eq('computer_id', computerId);
        if (delErr) throw delErr;

        const cleanDrives = drives.filter(
          (d) =>
            d.storage_drive_model_id !== null ||
            d.capacity_gb !== null ||
            Boolean(d.brand?.trim()) ||
            Boolean(d.model?.trim()) ||
            Boolean(d.form_factor?.trim()),
        );
        if (cleanDrives.length > 0) {
          const { error: insDrivesErr } = await supabase
            .from('storage_drives')
            .insert(
              cleanDrives.map((d, index) => ({
                computer_id: computerId!,
                storage_drive_model_id: d.storage_drive_model_id ?? null,
                capacity_gb: d.capacity_gb,
                form_factor: d.form_factor || null,
                brand: d.brand || null,
                model: d.model || null,
                model_number: d.model_number || null,
                nand_type: d.nand_type || null,
                read_mb_s: d.read_mb_s,
                write_mb_s: d.write_mb_s,
                is_primary: index === 0 ? true : d.is_primary,
                spec_url: getSafeHttpUrl(d.spec_url),
                spec_links: sanitizeSpecLinks(d.spec_links),
              })),
            );
          if (insDrivesErr) throw insDrivesErr;
        }
      }

      if (spareAdjustments && spareAdjustments.length > 0) {
        for (const adj of spareAdjustments) {
          if (adj.delta === 0) continue;
          const { error: rpcErr } = await supabase.rpc(
            'adjust_part_spare_count',
            {
              p_table: adj.table,
              p_id: adj.id,
              p_delta: adj.delta,
            },
          );
          if (rpcErr) throw rpcErr;
        }
      }

      if (computerId) {
        await evaluateAndPersistForComputer(computerId);
      }

      await refresh();
      return computerId!;
    },
    [evaluateAndPersistForComputer, refresh],
  );

  const applySpareTablePatch = useCallback(
    (
      table: SpareTableName,
      id: number,
      patch: {
        spare_count?: number;
        spec_url?: string | null;
        spec_links?: SpecLinkItem[];
      },
    ) => {
      const patchList = <T extends { id: number }>(list: T[]): T[] =>
        list.map((item) => (item.id === id ? { ...item, ...patch } : item));

      switch (table) {
        case 'cpus':
          setCpus(patchList);
          setComputers((prev) =>
            prev.map((c) =>
              c.cpu_id === id && c.cpu
                ? { ...c, cpu: { ...c.cpu, ...patch } }
                : c,
            ),
          );
          break;
        case 'gpu_cards':
          setGpuCards(patchList);
          setComputers((prev) =>
            prev.map((c) =>
              c.gpu_card_id === id && c.gpu_card
                ? { ...c, gpu_card: { ...c.gpu_card, ...patch } }
                : c,
            ),
          );
          break;
        case 'motherboards':
          setMotherboards(patchList);
          setComputers((prev) =>
            prev.map((c) =>
              c.motherboard_id === id && c.motherboard
                ? { ...c, motherboard: { ...c.motherboard, ...patch } }
                : c,
            ),
          );
          break;
        case 'ram_kits':
          setRamKits(patchList);
          setComputers((prev) =>
            prev.map((c) =>
              c.ram_kit_id === id && c.ram_kit
                ? { ...c, ram_kit: { ...c.ram_kit, ...patch } }
                : c,
            ),
          );
          break;
        case 'storage_drive_models':
          setStorageDriveModels(patchList);
          setComputers((prev) =>
            prev.map((c) =>
              c.storage_drives.some(
                (d) => d.storage_drive_model_id === id && d.storage_drive_model,
              )
                ? {
                    ...c,
                    storage_drives: c.storage_drives.map((d) =>
                      d.storage_drive_model_id === id && d.storage_drive_model
                        ? {
                            ...d,
                            storage_drive_model: {
                              ...d.storage_drive_model,
                              ...patch,
                            },
                          }
                        : d,
                    ),
                  }
                : c,
            ),
          );
          break;
        case 'psus':
          setPsus(patchList);
          setComputers((prev) =>
            prev.map((c) =>
              c.psu_id === id && c.psu
                ? { ...c, psu: { ...c.psu, ...patch } }
                : c,
            ),
          );
          break;
        case 'cases':
          setCases(patchList);
          setComputers((prev) =>
            prev.map((c) =>
              c.case_id === id && c.pc_case
                ? { ...c, pc_case: { ...c.pc_case, ...patch } }
                : c,
            ),
          );
          break;
        case 'coolers':
          setCoolers(patchList);
          setComputers((prev) =>
            prev.map((c) =>
              c.cooler_id === id && c.cooler
                ? { ...c, cooler: { ...c.cooler, ...patch } }
                : c,
            ),
          );
          break;
        case 'wifi_cards':
          setWifiCards(patchList);
          setComputers((prev) =>
            prev.map((c) =>
              c.wifi_card_id === id && c.wifi_card
                ? { ...c, wifi_card: { ...c.wifi_card, ...patch } }
                : c,
            ),
          );
          break;
      }
    },
    [],
  );

  const deleteComputer = useCallback(async (id: number) => {
    const { error: delErr } = await supabase
      .from('computers')
      .delete()
      .eq('id', id);
    if (delErr) throw delErr;
    setComputers((prev) => prev.filter((c) => c.id !== id));
    setCompatibilityRows((prev) => prev.filter((r) => r.computer_id !== id));
  }, []);

  const saveCpu = useCallback(
    async (
      payload: Omit<Cpu, 'id' | 'created_at' | 'updated_at'>,
      existingId?: number,
    ): Promise<Cpu> => {
      const { data, error: saveErr } = existingId
        ? await supabase
            .from('cpus')
            .update(payload)
            .eq('id', existingId)
            .select('*')
            .single()
        : await supabase.from('cpus').insert(payload).select('*').single();
      if (saveErr) throw saveErr;

      const normalized = normalizeLinksEntity(data as Cpu);
      setCpus((prev) => upsertSorted(prev, normalized, compareBrandName));
      if (existingId) {
        setComputers((prev) =>
          prev.map((c) =>
            c.cpu_id === normalized.id ? { ...c, cpu: normalized } : c,
          ),
        );
      }
      return normalized;
    },
    [],
  );

  const deleteCpu = useCallback(async (id: number) => {
    const { error: delErr } = await supabase.from('cpus').delete().eq('id', id);
    if (delErr) throw delErr;
    setCpus((prev) => prev.filter((c) => c.id !== id));
    setComputers((prev) =>
      prev.map((c) => {
        const hasBenchCpu = c.benchmarks.some((b) => b.cpu_id === id);
        if (c.cpu_id !== id && !hasBenchCpu) return c;
        return {
          ...c,
          ...(c.cpu_id === id ? { cpu_id: null, cpu: null } : {}),
          ...(hasBenchCpu
            ? {
                benchmarks: c.benchmarks.map((b) =>
                  b.cpu_id === id ? { ...b, cpu_id: null } : b,
                ),
              }
            : {}),
        };
      }),
    );
  }, []);

  const saveGpu = useCallback(
    async (
      payload: Omit<Gpu, 'id' | 'created_at' | 'updated_at'>,
      existingId?: number,
    ): Promise<Gpu> => {
      const { data, error: saveErr } = existingId
        ? await supabase
            .from('gpus')
            .update(payload)
            .eq('id', existingId)
            .select('*')
            .single()
        : await supabase.from('gpus').insert(payload).select('*').single();
      if (saveErr) throw saveErr;

      const normalized = normalizeLinksEntity(data as Gpu);
      setGpus((prev) => upsertSorted(prev, normalized, compareBrandName));

      if (existingId) {
        setGpuCards((prev) =>
          prev.map((card) =>
            card.gpu_id === normalized.id ? { ...card, gpu: normalized } : card,
          ),
        );
        setComputers((prev) =>
          prev.map((c) => {
            const matchGpu = c.gpu_id === normalized.id;
            const matchIgpu = c.igpu_id === normalized.id;
            const matchCardGpu = c.gpu_card?.gpu_id === normalized.id;
            if (!matchGpu && !matchIgpu && !matchCardGpu) return c;
            return {
              ...c,
              ...(matchGpu ? { gpu: normalized } : {}),
              ...(matchIgpu ? { igpu: normalized } : {}),
              ...(matchCardGpu && c.gpu_card
                ? { gpu_card: { ...c.gpu_card, gpu: normalized } }
                : {}),
            };
          }),
        );
        if (steamGames.length > 0) {
          const affected = computers.filter(
            (c) => c.gpu_id === existingId || c.igpu_id === existingId,
          );
          for (const rig of affected) {
            await evaluateAndPersistForComputer(rig.id);
          }
          if (affected.length > 0) {
            await refreshSteamData();
          }
        }
      }

      return normalized;
    },
    [
      computers,
      evaluateAndPersistForComputer,
      refreshSteamData,
      steamGames.length,
    ],
  );

  const deleteGpu = useCallback(async (id: number) => {
    const { error: delErr } = await supabase.from('gpus').delete().eq('id', id);
    if (delErr) throw delErr;
    setGpus((prev) => prev.filter((g) => g.id !== id));
    setComputers((prev) =>
      prev.map((c) => {
        const matchGpu = c.gpu_id === id;
        const matchIgpu = c.igpu_id === id;
        const hasBenchGpu = c.benchmarks.some((b) => b.gpu_id === id);
        if (!matchGpu && !matchIgpu && !hasBenchGpu) return c;
        return {
          ...c,
          ...(matchGpu ? { gpu_id: null, gpu: null } : {}),
          ...(matchIgpu ? { igpu_id: null, igpu: null } : {}),
          ...(hasBenchGpu
            ? {
                benchmarks: c.benchmarks.map((b) =>
                  b.gpu_id === id ? { ...b, gpu_id: null } : b,
                ),
              }
            : {}),
        };
      }),
    );
  }, []);

  const saveCatalogPart = useCallback(
    async (
      category: CatalogPartCategory,
      payload: Record<string, unknown>,
      existingId?: number,
    ): Promise<CatalogPart> => {
      const table = PART_CATEGORY_META[category].table;
      const cleanPayload = {
        ...payload,
        spec_url: getSafeHttpUrl(
          typeof payload.spec_url === 'string' ? payload.spec_url : null,
        ),
        spec_links: sanitizeSpecLinks(payload.spec_links),
      };
      const selectCols =
        category === 'gpu_card'
          ? '*, gpu:gpus!gpu_cards_gpu_id_fkey(*)'
          : '*';

      const { data, error: saveErr } = existingId
        ? await supabase
            .from(table)
            .update(cleanPayload)
            .eq('id', existingId)
            .select(selectCols)
            .single()
        : await supabase
            .from(table)
            .insert(cleanPayload)
            .select(selectCols)
            .single();
      if (saveErr) throw saveErr;

      const saved =
        category === 'gpu_card'
          ? normalizeGpuCard(data as unknown as GpuCard)
          : normalizeLinksEntity(data as unknown as Exclude<CatalogPart, GpuCard>);

      switch (category) {
        case 'gpu_card': {
          const card = saved as GpuCard;
          setGpuCards((prev) => upsertSorted(prev, card, compareBrandModel));
          if (existingId) {
            setComputers((prev) =>
              prev.map((c) =>
                c.gpu_card_id === card.id ? { ...c, gpu_card: card } : c,
              ),
            );
          }
          break;
        }
        case 'motherboard': {
          const mb = saved as Motherboard;
          setMotherboards((prev) => upsertSorted(prev, mb, compareBrandModel));
          if (existingId) {
            setComputers((prev) =>
              prev.map((c) =>
                c.motherboard_id === mb.id ? { ...c, motherboard: mb } : c,
              ),
            );
          }
          break;
        }
        case 'ram_kit': {
          const ram = saved as RamKit;
          setRamKits((prev) => upsertSorted(prev, ram, compareRamKit));
          if (existingId) {
            setComputers((prev) =>
              prev.map((c) =>
                c.ram_kit_id === ram.id ? { ...c, ram_kit: ram } : c,
              ),
            );
          }
          break;
        }
        case 'storage_drive_model': {
          const driveModel = saved as StorageDriveModel;
          setStorageDriveModels((prev) =>
            upsertSorted(prev, driveModel, compareBrandModel),
          );
          if (existingId) {
            setComputers((prev) =>
              prev.map((c) =>
                c.storage_drives.some(
                  (d) => d.storage_drive_model_id === driveModel.id,
                )
                  ? {
                      ...c,
                      storage_drives: c.storage_drives.map((d) =>
                        d.storage_drive_model_id === driveModel.id
                          ? { ...d, storage_drive_model: driveModel }
                          : d,
                      ),
                    }
                  : c,
              ),
            );
          }
          break;
        }
        case 'psu': {
          const psu = saved as Psu;
          setPsus((prev) => upsertSorted(prev, psu, comparePsu));
          if (existingId) {
            setComputers((prev) =>
              prev.map((c) => (c.psu_id === psu.id ? { ...c, psu } : c)),
            );
          }
          break;
        }
        case 'case': {
          const pcCase = saved as PcCase;
          setCases((prev) => upsertSorted(prev, pcCase, compareBrandModel));
          if (existingId) {
            setComputers((prev) =>
              prev.map((c) =>
                c.case_id === pcCase.id ? { ...c, pc_case: pcCase } : c,
              ),
            );
          }
          break;
        }
        case 'cooler': {
          const cooler = saved as Cooler;
          setCoolers((prev) => upsertSorted(prev, cooler, compareBrandModel));
          if (existingId) {
            setComputers((prev) =>
              prev.map((c) =>
                c.cooler_id === cooler.id ? { ...c, cooler } : c,
              ),
            );
          }
          break;
        }
        case 'wifi_card': {
          const wifi = saved as WifiCard;
          setWifiCards((prev) => upsertSorted(prev, wifi, compareBrandModel));
          if (existingId) {
            setComputers((prev) =>
              prev.map((c) =>
                c.wifi_card_id === wifi.id ? { ...c, wifi_card: wifi } : c,
              ),
            );
          }
          break;
        }
      }

      return saved;
    },
    [],
  );

  const deleteCatalogPart = useCallback(
    async (category: CatalogPartCategory, id: number) => {
      const table = PART_CATEGORY_META[category].table;
      const { error: delErr } = await supabase.from(table).delete().eq('id', id);
      if (delErr) throw delErr;

      switch (category) {
        case 'gpu_card':
          setGpuCards((prev) => prev.filter((x) => x.id !== id));
          setComputers((prev) =>
            prev.map((c) =>
              c.gpu_card_id === id
                ? { ...c, gpu_card_id: null, gpu_card: null }
                : c,
            ),
          );
          break;
        case 'motherboard':
          setMotherboards((prev) => prev.filter((x) => x.id !== id));
          setComputers((prev) =>
            prev.map((c) =>
              c.motherboard_id === id
                ? { ...c, motherboard_id: null, motherboard: null }
                : c,
            ),
          );
          break;
        case 'ram_kit':
          setRamKits((prev) => prev.filter((x) => x.id !== id));
          setComputers((prev) =>
            prev.map((c) =>
              c.ram_kit_id === id
                ? { ...c, ram_kit_id: null, ram_kit: null }
                : c,
            ),
          );
          break;
        case 'storage_drive_model':
          setStorageDriveModels((prev) => prev.filter((x) => x.id !== id));
          setComputers((prev) =>
            prev.map((c) =>
              c.storage_drives.some((d) => d.storage_drive_model_id === id)
                ? {
                    ...c,
                    storage_drives: c.storage_drives.map((d) =>
                      d.storage_drive_model_id === id
                        ? {
                            ...d,
                            storage_drive_model_id: null,
                            storage_drive_model: null,
                          }
                        : d,
                    ),
                  }
                : c,
            ),
          );
          break;
        case 'psu':
          setPsus((prev) => prev.filter((x) => x.id !== id));
          setComputers((prev) =>
            prev.map((c) =>
              c.psu_id === id ? { ...c, psu_id: null, psu: null } : c,
            ),
          );
          break;
        case 'case':
          setCases((prev) => prev.filter((x) => x.id !== id));
          setComputers((prev) =>
            prev.map((c) =>
              c.case_id === id ? { ...c, case_id: null, pc_case: null } : c,
            ),
          );
          break;
        case 'cooler':
          setCoolers((prev) => prev.filter((x) => x.id !== id));
          setComputers((prev) =>
            prev.map((c) =>
              c.cooler_id === id ? { ...c, cooler_id: null, cooler: null } : c,
            ),
          );
          break;
        case 'wifi_card':
          setWifiCards((prev) => prev.filter((x) => x.id !== id));
          setComputers((prev) =>
            prev.map((c) =>
              c.wifi_card_id === id
                ? { ...c, wifi_card_id: null, wifi_card: null }
                : c,
            ),
          );
          break;
      }
    },
    [],
  );

  const adjustSpareCount = useCallback(
    async (
      table: SpareTableName,
      id: number,
      delta: number,
    ): Promise<number> => {
      const { data, error: rpcErr } = await supabase.rpc(
        'adjust_part_spare_count',
        {
          p_table: table,
          p_id: id,
          p_delta: delta,
        },
      );
      if (rpcErr) throw rpcErr;
      const nextCount = data as number;
      applySpareTablePatch(table, id, { spare_count: nextCount });
      return nextCount;
    },
    [applySpareTablePatch],
  );

  const updateCatalogPartLinks = useCallback(
    async (
      table: Exclude<SpareTableName, 'cpus'>,
      id: number,
      specUrl: string | null,
      specLinks: SpecLinkItem[],
    ): Promise<void> => {
      const cleanUrl = getSafeHttpUrl(specUrl);
      const cleanLinks = sanitizeSpecLinks(specLinks);
      const { error: updErr } = await supabase
        .from(table)
        .update({
          spec_url: cleanUrl,
          spec_links: cleanLinks,
        })
        .eq('id', id);
      if (updErr) throw updErr;
      applySpareTablePatch(table, id, {
        spec_url: cleanUrl,
        spec_links: cleanLinks,
      });
    },
    [applySpareTablePatch],
  );

  const saveBenchmark = useCallback(
    async (
      payload: Omit<Benchmark, 'id' | 'created_at' | 'updated_at'>,
      existingId?: number,
    ): Promise<void> => {
      const { data, error: saveErr } = existingId
        ? await supabase
            .from('benchmarks')
            .update(payload)
            .eq('id', existingId)
            .select('*')
            .single()
        : await supabase.from('benchmarks').insert(payload).select('*').single();
      if (saveErr) throw saveErr;
      const saved = data as Benchmark;
      setComputers((prev) =>
        prev.map((c) =>
          c.id === saved.computer_id
            ? {
                ...c,
                benchmarks: upsertSorted(
                  c.benchmarks,
                  saved,
                  compareBenchmarksNewestFirst,
                ),
              }
            : c,
        ),
      );
    },
    [],
  );

  const deleteBenchmark = useCallback(async (id: number) => {
    const { error: delErr } = await supabase
      .from('benchmarks')
      .delete()
      .eq('id', id);
    if (delErr) throw delErr;
    setComputers((prev) =>
      prev.map((c) =>
        c.benchmarks.some((b) => b.id === id)
          ? { ...c, benchmarks: c.benchmarks.filter((b) => b.id !== id) }
          : c,
      ),
    );
  }, []);

  const updateCpuLinks = useCallback(
    async (
      id: number,
      specUrl: string | null,
      specLinks: SpecLinkItem[],
    ): Promise<void> => {
      const cleanUrl = getSafeHttpUrl(specUrl);
      const cleanLinks = sanitizeSpecLinks(specLinks);
      const { error: updErr } = await supabase
        .from('cpus')
        .update({
          spec_url: cleanUrl,
          spec_links: cleanLinks,
        })
        .eq('id', id);
      if (updErr) throw updErr;
      applySpareTablePatch('cpus', id, {
        spec_url: cleanUrl,
        spec_links: cleanLinks,
      });
    },
    [applySpareTablePatch],
  );

  const updateGpuLinks = useCallback(
    async (
      id: number,
      specUrl: string | null,
      specLinks: SpecLinkItem[],
    ): Promise<void> => {
      const cleanUrl = getSafeHttpUrl(specUrl);
      const cleanLinks = sanitizeSpecLinks(specLinks);
      const { error: updErr } = await supabase
        .from('gpus')
        .update({
          spec_url: cleanUrl,
          spec_links: cleanLinks,
        })
        .eq('id', id);
      if (updErr) throw updErr;

      const patch = { spec_url: cleanUrl, spec_links: cleanLinks };
      setGpus((prev) =>
        prev.map((g) => (g.id === id ? { ...g, ...patch } : g)),
      );
      setGpuCards((prev) =>
        prev.map((card) =>
          card.gpu_id === id && card.gpu
            ? { ...card, gpu: { ...card.gpu, ...patch } }
            : card,
        ),
      );
      setComputers((prev) =>
        prev.map((c) => {
          const matchGpu = c.gpu_id === id && c.gpu;
          const matchIgpu = c.igpu_id === id && c.igpu;
          const matchCardGpu = c.gpu_card?.gpu_id === id && c.gpu_card.gpu;
          if (!matchGpu && !matchIgpu && !matchCardGpu) return c;
          return {
            ...c,
            ...(matchGpu && c.gpu ? { gpu: { ...c.gpu, ...patch } } : {}),
            ...(matchIgpu && c.igpu ? { igpu: { ...c.igpu, ...patch } } : {}),
            ...(matchCardGpu && c.gpu_card && c.gpu_card.gpu
              ? {
                  gpu_card: {
                    ...c.gpu_card,
                    gpu: { ...c.gpu_card.gpu, ...patch },
                  },
                }
              : {}),
          };
        }),
      );
    },
    [],
  );

  const updateStorageDriveLinks = useCallback(
    async (
      id: number,
      specUrl: string | null,
      specLinks: SpecLinkItem[],
    ): Promise<void> => {
      const cleanUrl = getSafeHttpUrl(specUrl);
      const cleanLinks = sanitizeSpecLinks(specLinks);
      const { error: updErr } = await supabase
        .from('storage_drives')
        .update({
          spec_url: cleanUrl,
          spec_links: cleanLinks,
        })
        .eq('id', id);
      if (updErr) throw updErr;
      setComputers((prev) =>
        prev.map((c) =>
          c.storage_drives.some((d) => d.id === id)
            ? {
                ...c,
                storage_drives: c.storage_drives.map((d) =>
                  d.id === id
                    ? { ...d, spec_url: cleanUrl, spec_links: cleanLinks }
                    : d,
                ),
              }
            : c,
        ),
      );
    },
    [],
  );

  const updateComputerPartSlotLinks = useCallback(
    async (
      computerId: number,
      currentMap: PartSpecLinksMap,
      slot: ComputerPartLinkSlot,
      entry: PartSpecLinkEntry | null,
    ): Promise<void> => {
      const nextRaw: PartSpecLinksMap = { ...currentMap };
      if (entry) {
        nextRaw[slot] = entry;
      } else {
        delete nextRaw[slot];
      }
      const cleaned = sanitizePartSpecLinks(nextRaw);
      const { error: updErr } = await supabase
        .from('computers')
        .update({ part_spec_links: cleaned })
        .eq('id', computerId);
      if (updErr) throw updErr;
      setComputers((prev) =>
        prev.map((c) =>
          c.id === computerId ? { ...c, part_spec_links: cleaned } : c,
        ),
      );
    },
    [],
  );

  const saveSteamGameOverride = useCallback(
    async (appId: number, patch: SteamGameOverridePatch): Promise<void> => {
      const hasAnyReq =
        patch.min_directx !== null ||
        patch.rec_directx !== null ||
        patch.min_vram_gb !== null ||
        patch.rec_vram_gb !== null ||
        patch.min_ram_gb !== null ||
        patch.rec_ram_gb !== null ||
        patch.storage_gb !== null;

      const reqStatus: SteamRequirementsStatus = hasAnyReq
        ? 'parsed'
        : 'missing';

      const { data: updatedGame, error: updErr } = await supabase
        .from('steam_library')
        .update({
          ...patch,
          manual_override: true,
          requirements_status: reqStatus,
        })
        .eq('app_id', appId)
        .select('*')
        .single();
      if (updErr) throw updErr;

      const game = updatedGame as SteamGame;
      if (computers.length > 0) {
        const nowIso = new Date().toISOString();
        const rows = computers.map((rig) => {
          const res = evaluateRigGameCompatibility(rig, game);
          return {
            computer_id: rig.id,
            steam_app_id: game.app_id,
            status: res.status,
            blocking_reason: res.blocking_reason,
            evaluated_at: nowIso,
          };
        });
        const chunkSize = 500;
        for (let i = 0; i < rows.length; i += chunkSize) {
          const { error: compatErr } = await supabase
            .from('build_game_compatibility')
            .upsert(rows.slice(i, i + chunkSize), {
              onConflict: 'computer_id,steam_app_id',
            });
          if (compatErr) throw compatErr;
        }
      }

      await refreshSteamData();
    },
    [computers, refreshSteamData],
  );

  const resetSteamGameOverride = useCallback(
    async (game: SteamGame): Promise<void> => {
      const parsed = parseSteamPcRequirements(game.raw_requirements);
      const reqStatus: SteamRequirementsStatus = parsed.hasAnyRequirement
        ? 'parsed'
        : 'missing';

      const { data: updatedGame, error: updErr } = await supabase
        .from('steam_library')
        .update({
          min_directx: parsed.min_directx,
          rec_directx: parsed.rec_directx,
          min_vram_gb: parsed.min_vram_gb,
          rec_vram_gb: parsed.rec_vram_gb,
          min_ram_gb: parsed.min_ram_gb,
          rec_ram_gb: parsed.rec_ram_gb,
          storage_gb: parsed.storage_gb,
          manual_override: false,
          override_notes: null,
          requirements_status: reqStatus,
        })
        .eq('app_id', game.app_id)
        .select('*')
        .single();
      if (updErr) throw updErr;

      const nextGame = updatedGame as SteamGame;
      if (computers.length > 0) {
        const nowIso = new Date().toISOString();
        const rows = computers.map((rig) => {
          const res = evaluateRigGameCompatibility(rig, nextGame);
          return {
            computer_id: rig.id,
            steam_app_id: nextGame.app_id,
            status: res.status,
            blocking_reason: res.blocking_reason,
            evaluated_at: nowIso,
          };
        });
        const chunkSize = 500;
        for (let i = 0; i < rows.length; i += chunkSize) {
          const { error: compatErr } = await supabase
            .from('build_game_compatibility')
            .upsert(rows.slice(i, i + chunkSize), {
              onConflict: 'computer_id,steam_app_id',
            });
          if (compatErr) throw compatErr;
        }
      }

      await refreshSteamData();
    },
    [computers, refreshSteamData],
  );

  const reevaluateAllSteamCompatibility = useCallback(async (): Promise<{
    computersEvaluated: number;
    gamesEvaluated: number;
    rowsUpserted: number;
  }> => {
    const { data, error: fnErr } = await supabase.functions.invoke(
      'sync-steam-library',
      {
        body: { action: 'evaluate_all' },
      },
    );
    if (fnErr) throw fnErr;
    const result = data as {
      status?: string;
      error?: string;
      computersEvaluated?: number;
      gamesEvaluated?: number;
      rowsUpserted?: number;
    };
    if (result.status === 'error') {
      throw new Error(result.error || 'Failed to evaluate Steam compatibility.');
    }
    await refreshSteamData();
    return {
      computersEvaluated: result.computersEvaluated ?? 0,
      gamesEvaluated: result.gamesEvaluated ?? 0,
      rowsUpserted: result.rowsUpserted ?? 0,
    };
  }, [refreshSteamData]);

  return {
    computers,
    cpus,
    gpus,
    gpuCards,
    motherboards,
    ramKits,
    storageDriveModels,
    psus,
    cases,
    coolers,
    wifiCards,
    steamGames,
    compatibilityRows,
    loading,
    error,
    refresh,
    refreshSteamData,
    saveSteamGameOverride,
    resetSteamGameOverride,
    reevaluateAllSteamCompatibility,
    saveComputer,
    deleteComputer,
    saveCpu,
    deleteCpu,
    saveGpu,
    deleteGpu,
    saveCatalogPart,
    deleteCatalogPart,
    adjustSpareCount,
    updateCatalogPartLinks,
    saveBenchmark,
    deleteBenchmark,
    updateCpuLinks,
    updateGpuLinks,
    updateStorageDriveLinks,
    updateComputerPartSlotLinks,
  };
}
