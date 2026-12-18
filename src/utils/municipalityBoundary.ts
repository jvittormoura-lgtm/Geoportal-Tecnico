import { resolvePublicAssetUrl } from './assetUrl';

const MUNICIPALITIES_GEOJSON_PATH = 'data/sp_municipios_ibge.geojson';

const MUNICIPALITY_ALIASES: Record<string, string[]> = {
  'EMBU': ['EMBU DAS ARTES'],
  'EMBU DAS ARTES': ['EMBU'],
  'MOJI MIRIM': ['MOGI MIRIM'],
  'MOGI MIRIM': ['MOJI MIRIM'],
  'MOJI GUACU': ['MOGI GUACU'],
  'MOGI GUACU': ['MOJI GUACU'],
  'MOJI DAS CRUZES': ['MOGI DAS CRUZES'],
  'MOGI DAS CRUZES': ['MOJI DAS CRUZES'],
  'SAO LUIS DO PARAITINGA': ['SAO LUIZ DO PARAITINGA'],
  'SAO LUIZ DO PARAITINGA': ['SAO LUIS DO PARAITINGA'],
  'FLORINIA': ['FLORINEA'],
  'FLORINEA': ['FLORINIA'],
  'BRODOSQUI': ['BRODOWSKI'],
  'BRODOWSKI': ['BRODOSQUI'],
  'LUIS ANTONIO': ['LUIZ ANTONIO'],
  'LUIZ ANTONIO': ['LUIS ANTONIO'],
  'LUIZIANIA': ['LUISIANIA'],
  'LUISIANIA': ['LUIZIANIA'],
  'SANTANA DO PARNAIBA': ['SANTANA DE PARNAIBA'],
  'SANTA BARBARA DO OESTE': ['SANTA BARBARA D OESTE'],
  'ESTRELA DO OESTE': ['ESTRELA D OESTE'],
  'PALMEIRA DO OESTE': ['PALMEIRA D OESTE'],
  'APARECIDA DO OESTE': ['APARECIDA D OESTE'],
  'SANTA CLARA DO OESTE': ['SANTA CLARA D OESTE'],
  'SANTA RITA DO OESTE': ['SANTA RITA D OESTE'],
  'GUARANI DO OESTE': ['GUARANI D OESTE'],
  'SAO JOAO DO PAU DALHO': ['SAO JOAO DO PAU D ALHO'],
  'ITAPECERICA': ['ITAPECERICA DA SERRA'],
  'FERRAZ': ['FERRAZ DE VASCONCELOS'],
  'ITAQUA': ['ITAQUAQUECETUBA'],
  'LENCOS PAULISTA': ['LENCOIS PAULISTA'],
};

interface MunicipalityIndex {
  byKey: Map<string, GeoJSON.Feature>;
  byCompactKey: Map<string, GeoJSON.Feature>;
}

let cachedIndexPromise: Promise<MunicipalityIndex> | null = null;

/**
 * Normalizes a municipality name into a canonical uppercase ASCII key
 * resistant to accents, punctuation, hyphens, apostrophes, and trailing "/SP".
 */
export function normalizeMunicipalityKey(name: string): string {
  if (!name) return '';
  return String(name)
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s*[-/]\s*SP\s*$/, '')
    .replace(/['’`\-_.,/()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function loadMunicipalityIndex(): Promise<MunicipalityIndex> {
  if (cachedIndexPromise) {
    return cachedIndexPromise;
  }

  cachedIndexPromise = (async () => {
    const url = resolvePublicAssetUrl(MUNICIPALITIES_GEOJSON_PATH);
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Falha ao carregar malha municipal (${response.status})`);
    }
    const geojson = (await response.json()) as GeoJSON.FeatureCollection;
    const byKey = new Map<string, GeoJSON.Feature>();
    const byCompactKey = new Map<string, GeoJSON.Feature>();

    const features = Array.isArray(geojson?.features) ? geojson.features : [];
    for (const feature of features) {
      if (!feature || !feature.geometry) continue;
      const props = feature.properties || {};
      const candidateNames = [
        props['NOME DO MUNICÍPIO'],
        props['NOME DO MUNICIPIO'],
        props.municipio,
        props.nome,
        props.NOME,
        props.NM_MUN,
      ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);

      for (const rawName of candidateNames) {
        const key = normalizeMunicipalityKey(rawName);
        if (!key) continue;
        if (!byKey.has(key)) {
          byKey.set(key, feature);
        }
        const compact = key.replace(/\s+/g, '');
        if (compact && !byCompactKey.has(compact)) {
          byCompactKey.set(compact, feature);
        }
      }
    }

    return { byKey, byCompactKey };
  })().catch((err) => {
    // Allow retry on subsequent calls if a transient network failure occurred
    cachedIndexPromise = null;
    throw err;
  });

  return cachedIndexPromise;
}

/**
 * Resolves the official IBGE/IGC GeoJSON boundary feature for a given SP municipality name.
 * Lazily loads and caches the 645-municipality mesh on first call.
 */
export async function findMunicipalityBoundary(
  municipioName: string
): Promise<GeoJSON.Feature | null> {
  const rawKey = normalizeMunicipalityKey(municipioName);
  if (!rawKey) return null;

  try {
    const { byKey, byCompactKey } = await loadMunicipalityIndex();

    const candidates: string[] = [rawKey];

    if (MUNICIPALITY_ALIASES[rawKey]) {
      candidates.push(...MUNICIPALITY_ALIASES[rawKey]);
    }
    if (rawKey.startsWith('MOJI ')) {
      candidates.push(rawKey.replace(/^MOJI /, 'MOGI '));
    }
    if (rawKey.startsWith('MOGI ')) {
      candidates.push(rawKey.replace(/^MOGI /, 'MOJI '));
    }
    if (rawKey.includes(' DO OESTE')) {
      candidates.push(rawKey.replace(' DO OESTE', ' D OESTE'));
    }
    if (rawKey.includes(' D OESTE')) {
      candidates.push(rawKey.replace(' D OESTE', ' DO OESTE'));
    }
    if (rawKey.includes('SAO LUIS')) {
      candidates.push(rawKey.replace('SAO LUIS', 'SAO LUIZ'));
    }
    if (rawKey.includes('SAO LUIZ')) {
      candidates.push(rawKey.replace('SAO LUIZ', 'SAO LUIS'));
    }

    for (const key of candidates) {
      const match = byKey.get(key);
      if (match) return match;
    }

    for (const key of candidates) {
      const compactMatch = byCompactKey.get(key.replace(/\s+/g, ''));
      if (compactMatch) return compactMatch;
    }

    return null;
  } catch (err) {
    console.warn('Não foi possível resolver o perímetro municipal:', err);
    return null;
  }
}
