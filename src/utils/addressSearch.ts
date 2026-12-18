import { GisLayer } from '../types/gis';
import {
  getFeatureDispensa,
  getFeatureDisplayProtocolo,
  getFeatureMunicipio,
  getFeatureProtocolo,
} from './geoJsonParser';
import {
  getCachedMunicipalitySearchCatalogSync,
  getMunicipalitySearchCatalog,
  MunicipalitySearchEntry,
  normalizeMunicipalityKey,
} from './municipalityBoundary';

export type SearchResultCategory = 'empreendimento' | 'municipio' | 'endereco';

export interface UnifiedSearchResult {
  id: string;
  category: SearchResultCategory;
  title: string;
  subtitle: string;
  lat: number;
  lon: number;
  /** Standardized Leaflet bounds: [southLat, northLat, westLon, eastLon] */
  bbox?: [number, number, number, number];
  zoomHint?: number;
  isCep?: boolean;
  inSaoPaulo?: boolean;
  score: number;
}

export interface NormalizedAddressQuery {
  original: string;
  expanded: string;
  /** Street/address without trailing house number when separated */
  streetWithoutNumber: string;
  houseNumber: string | null;
  hasExplicitCityOrState: boolean;
  explicitNonSpState: boolean;
  contextualQuery: string;
  isHighwayOrLoteamento: boolean;
}

// São Paulo State geographic reference
const SP_CENTER_LAT = -23.55;
const SP_CENTER_LON = -46.63;
// Photon bbox format: minLon,minLat,maxLon,maxLat
const SP_PHOTON_BBOX = '-53.11,-25.31,-44.16,-19.78';
// Nominatim viewbox format: left(minLon),top(maxLat),right(maxLon),bottom(minLat)
const SP_NOMINATIM_VIEWBOX = '-53.11,-19.78,-44.16,-25.31';

const NON_SP_BR_UFS = new Set([
  'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA',
  'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN',
  'RS', 'RO', 'RR', 'SC', 'SE', 'TO',
]);

const NON_SP_STATE_NAMES = [
  'RIO DE JANEIRO', 'MINAS GERAIS', 'PARANA', 'SANTA CATARINA',
  'RIO GRANDE DO SUL', 'BAHIA', 'PERNAMBUCO', 'CEARA', 'GOIAS',
  'DISTRITO FEDERAL', 'BRASILIA', 'ESPIRITO SANTO', 'MATO GROSSO',
  'MATO GROSSO DO SUL', 'AMAZONAS', 'MARANHAO', 'PARAIBA',
  'RIO GRANDE DO NORTE', 'SERGIPE', 'ALAGOAS', 'PIAUI', 'TOCANTINS',
  'RONDONIA', 'AMAPA', 'RORAIMA', 'BELO HORIZONTE', 'CURITIBA',
  'PORTO ALEGRE', 'FLORIANOPOLIS', 'RECIFE', 'FORTALEZA', 'GOIANIA',
  'MANAUS', 'CUIABA', 'JOAO PESSOA', 'MACEIO',
];

const PREPOSITION_OR_STREET_WORDS = new Set([
  'DA', 'DO', 'DE', 'DOS', 'DAS', 'NA', 'NO', 'EM', 'A', 'O', 'E',
  'RUA', 'AVENIDA', 'PRACA', 'VILA', 'JARDIM', 'PARQUE', 'LARGO',
  'ALAMEDA', 'ESTRADA', 'RODOVIA', 'SAO', 'SANTO', 'SANTA',
]);

const BRAZILIAN_STATE_NAME_TO_UF: Record<string, string> = {
  'SAO PAULO': 'SP',
  'RIO DE JANEIRO': 'RJ',
  'MINAS GERAIS': 'MG',
  'PARANA': 'PR',
  'SANTA CATARINA': 'SC',
  'RIO GRANDE DO SUL': 'RS',
  'BAHIA': 'BA',
  'PERNAMBUCO': 'PE',
  'CEARA': 'CE',
  'GOIAS': 'GO',
  'DISTRITO FEDERAL': 'DF',
  'ESPIRITO SANTO': 'ES',
  'MATO GROSSO': 'MT',
  'MATO GROSSO DO SUL': 'MS',
  'PARA': 'PA',
  'AMAZONAS': 'AM',
  'MARANHAO': 'MA',
  'PARAIBA': 'PB',
  'RIO GRANDE DO NORTE': 'RN',
  'SERGIPE': 'SE',
  'ALAGOAS': 'AL',
  'PIAUI': 'PI',
  'TOCANTINS': 'TO',
  'RONDONIA': 'RO',
  'ACRE': 'AC',
  'AMAPA': 'AP',
  'RORAIMA': 'RR',
};

const MUNICIPALITY_SEARCH_SYNONYMS: Record<string, string[]> = {
  'EMBU': ['EMBU DAS ARTES'],
  'MOJI MIRIM': ['MOGI MIRIM'],
  'MOGI GUACU': ['MOJI GUACU'],
  'MOGI DAS CRUZES': ['MOJI DAS CRUZES'],
  'SAO LUIS DO PARAITINGA': ['SAO LUIZ DO PARAITINGA'],
  'FLORINIA': ['FLORINEA'],
  'BRODOWSKI': ['BRODOSQUI'],
};

// Short-TTL in-memory cache (5 minutes)
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 120;

interface CacheBucket<T> {
  expiresAt: number;
  data: T;
}

const remoteSearchCache = new Map<string, CacheBucket<UnifiedSearchResult[]>>();
const viaCepCache = new Map<string, CacheBucket<ViaCepResponse | null>>();

interface ViaCepResponse {
  cep?: string;
  logradouro?: string;
  complemento?: string;
  bairro?: string;
  localidade?: string;
  uf?: string;
  erro?: boolean | string;
}

function getCache<T>(map: Map<string, CacheBucket<T>>, key: string): T | undefined {
  const entry = map.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    map.delete(key);
    return undefined;
  }
  return entry.data;
}

function setCache<T>(map: Map<string, CacheBucket<T>>, key: string, data: T): void {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, data });
}

/**
 * Accent-free uppercase normalization using Unicode NFD decomposition.
 */
export function normalizeAscii(value: string): string {
  if (!value) return '';
  return String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts an 8-digit Brazilian CEP if the input matches a CEP pattern (`00000-000` or `00000000`).
 */
export function extractCepDigits(query: string): string | null {
  const trimmed = query.trim();
  const match = trimmed.match(/^(\d{2})\.?(\d{3})-?(\d{3})$/);
  if (!match) return null;
  return `${match[1]}${match[2]}${match[3]}`;
}

export function formatCep(digits: string): string {
  const clean = digits.replace(/\D/g, '');
  if (clean.length !== 8) return digits;
  return `${clean.slice(0, 5)}-${clean.slice(5)}`;
}

/**
 * Normalizes Brazilian street abbreviations, preserves house numbers separately,
 * and appends "São Paulo, Brasil" context when city/state is omitted.
 */
export function normalizeBrazilianAddressQuery(rawQuery: string): NormalizedAddressQuery {
  const original = rawQuery.trim().replace(/\s+/g, ' ');

  // Expand common Brazilian street/place abbreviations cleanly
  let expanded = original
    .replace(/\b(av\.?)(?=\s+[a-zA-ZÀ-ÿ0-9])/gi, 'Avenida')
    .replace(/(^|[,\s])(r\.)(?=\s+[a-zA-ZÀ-ÿ0-9])/gi, '$1Rua')
    .replace(/^(r)(?=\s+[a-zA-ZÀ-ÿ]{3,})/i, 'Rua')
    .replace(/\b(rod\.?)(?=\s+[a-zA-ZÀ-ÿ0-9])/gi, 'Rodovia')
    .replace(/\b(estr?\.?)(?=\s+[a-zA-ZÀ-ÿ0-9])/gi, 'Estrada')
    .replace(/\b(al\.?)(?=\s+[a-zA-ZÀ-ÿ0-9])/gi, 'Alameda')
    .replace(/\b(p[cç]a?\.?)(?=\s+[a-zA-ZÀ-ÿ0-9])/gi, 'Praça')
    .replace(/\b(tv\.?|trav\.?)(?=\s+[a-zA-ZÀ-ÿ0-9])/gi, 'Travessa')
    .replace(/\b(jd\.?)(?=\s+[a-zA-ZÀ-ÿ0-9])/gi, 'Jardim')
    .replace(/\b(pqe?\.?)(?=\s+[a-zA-ZÀ-ÿ0-9])/gi, 'Parque')
    .replace(/\b(vl\.?)(?=\s+[a-zA-ZÀ-ÿ0-9])/gi, 'Vila')
    .replace(/\b(lgo\.?)(?=\s+[a-zA-ZÀ-ÿ0-9])/gi, 'Largo')
    .replace(/\b(conj\.?|cj\.?)(?=\s+[a-zA-ZÀ-ÿ0-9])/gi, 'Conjunto')
    .replace(/\s+/g, ' ')
    .trim();

  const upper = normalizeAscii(expanded);

  // Detect highways (SP-330, BR-116, KM 42) or loteamentos
  const isHighwayOrLoteamento =
    /\b(RODOVIA|ESTRADA|SP[-\s]?\d{2,3}|BR[-\s]?\d{2,3}|KM\s*\d+|LOTEAMENTO|CONDOMINIO|RESIDENCIAL|CHACARA|GLEBA|FAZENDA)\b/i.test(
      upper
    );

  // Preserve house number separately without confusing highways (SP-330, BR-116, km 20) or CEPs
  let houseNumber: string | null = null;
  let streetWithoutNumber = expanded;

  const isHighwayCodeAt = (str: string, numIndex: number): boolean => {
    const prefix = str.slice(Math.max(0, numIndex - 6), numIndex).toUpperCase();
    return /(SP|BR|KM|PR|MG|RJ)[-\s.]*$/i.test(prefix);
  };

  // Pattern 1: explicit "nº 123" / "n. 123" / ", 123"
  const explicitNumMatch = expanded.match(/(?:,\s*|\s+n[°ºo.]?\s*)(\d{1,5}[A-Za-z]?)(?=\s*(?:,|-|$|\s+[A-Za-zÀ-ÿ]))/i);
  if (explicitNumMatch && explicitNumMatch.index !== undefined && !isHighwayCodeAt(expanded, explicitNumMatch.index)) {
    houseNumber = explicitNumMatch[1];
    streetWithoutNumber = (
      expanded.slice(0, explicitNumMatch.index) +
      expanded.slice(explicitNumMatch.index + explicitNumMatch[0].length)
    )
      .replace(/\s*,\s*,/g, ',')
      .replace(/\s+/g, ' ')
      .trim();
  } else {
    // Pattern 2: trailing number right after street name (e.g. "Avenida Paulista 1578" or "Rua Augusta 400 Campinas")
    const streetNumMatch = expanded.match(
      /^((?:Avenida|Rua|Alameda|Praça|Travessa|Estrada|Largo)\s+[A-Za-zÀ-ÿ0-9\s.'-]+?)\s+(\d{1,5})(?=\s*(?:,|-|$|\s+[A-Za-zÀ-ÿ]))/i
    );
    if (streetNumMatch && !isHighwayCodeAt(expanded, streetNumMatch[1].length)) {
      houseNumber = streetNumMatch[2];
      const rest = expanded.slice(streetNumMatch[0].length).trim();
      streetWithoutNumber = rest ? `${streetNumMatch[1]}, ${rest.replace(/^,\s*/, '')}` : streetNumMatch[1];
    }
  }

  // Detect explicit Brazilian UF or non-SP state/capital mention without false positives on SP names (e.g. "Praça da Sé", "Paraibuna")
  let explicitNonSpState = false;
  let hasExplicitUf = false;

  // 1) Delimited UF (e.g. "Campinas - SP", "Curitiba/PR", "Belo Horizonte, MG")
  const delimitedUfRegex = /(?:[,\-/])\s*([A-Z]{2})(?=$|[\s,\-/])/g;
  let ufMatch: RegExpExecArray | null;
  while ((ufMatch = delimitedUfRegex.exec(upper)) !== null) {
    const tok = ufMatch[1];
    if (tok === 'SP') {
      hasExplicitUf = true;
    } else if (NON_SP_BR_UFS.has(tok)) {
      hasExplicitUf = true;
      explicitNonSpState = true;
    }
  }

  // 2) Trailing space-separated UF (e.g. "Curitiba PR" or "Campinas SP Brasil"), guarding prepositions ("Praça da Sé")
  if (!hasExplicitUf) {
    const trailingUfMatch = upper.match(/\b([A-Z]+)\s+([A-Z]{2})(?:\s*,?\s*(?:BRASIL|BRAZIL))?$/);
    if (trailingUfMatch) {
      const prevWord = trailingUfMatch[1];
      const tok = trailingUfMatch[2];
      if (!PREPOSITION_OR_STREET_WORDS.has(prevWord)) {
        if (tok === 'SP') {
          hasExplicitUf = true;
        } else if (NON_SP_BR_UFS.has(tok)) {
          hasExplicitUf = true;
          explicitNonSpState = true;
        }
      }
    }
  }

  if (!explicitNonSpState) {
    for (const st of NON_SP_STATE_NAMES) {
      const wordRegex = new RegExp(`(?:^|[\\s,\\-/])${st}(?:$|[\\s,\\-/])`);
      if (wordRegex.test(upper)) {
        hasExplicitUf = true;
        explicitNonSpState = true;
        break;
      }
    }
    // Match "Pará" or "Acre" only when explicitly delimited as a state (e.g. "Belém, Pará")
    if (!explicitNonSpState && /(?:[,\-/])\s*(?:PARA|ACRE)(?=$|[\s,\-/])/.test(upper)) {
      hasExplicitUf = true;
      explicitNonSpState = true;
    }
  }

  const hasSpMention = upper.includes('SAO PAULO') || /\bSP\b/.test(upper);
  const commaParts = expanded
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !/^\d{1,5}[A-Za-z]?$/.test(p));

  const hasExplicitCityOrState = hasExplicitUf || hasSpMention || commaParts.length >= 2;

  let contextualQuery = expanded;
  if (!hasExplicitCityOrState) {
    contextualQuery = `${expanded}, São Paulo, Brasil`;
  } else if (!upper.includes('BRASIL') && !upper.includes('BRAZIL')) {
    contextualQuery = `${expanded}, Brasil`;
  }

  return {
    original,
    expanded,
    streetWithoutNumber,
    houseNumber,
    hasExplicitCityOrState,
    explicitNonSpState,
    contextualQuery,
    isHighwayOrLoteamento,
  };
}

function isInSaoPauloBounds(lat: number, lon: number, stateText?: string): boolean {
  if (stateText) {
    const normState = normalizeAscii(stateText);
    if (normState === 'SP' || normState.includes('SAO PAULO')) return true;
    for (const stName of Object.keys(BRAZILIAN_STATE_NAME_TO_UF)) {
      if (stName !== 'SAO PAULO' && normState.includes(stName)) return false;
    }
  }
  return lat >= -25.35 && lat <= -19.72 && lon >= -53.15 && lon <= -44.10;
}

function toUfAbbrev(state?: string): string {
  if (!state) return '';
  const norm = normalizeAscii(state);
  if (norm.length === 2) return norm;
  return BRAZILIAN_STATE_NAME_TO_UF[norm] || state.trim();
}

function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function computeFeatureBoundsAndCenter(
  geometry: GeoJSON.Geometry | null | undefined
): { lat: number; lon: number; bbox?: [number, number, number, number] } | null {
  if (!geometry) return null;

  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;

  const visit = (coords: any): void => {
    if (!Array.isArray(coords) || coords.length === 0) return;
    if (typeof coords[0] === 'number' && typeof coords[1] === 'number') {
      const lon = coords[0];
      const lat = coords[1];
      if (isFinite(lat) && isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
      }
      return;
    }
    for (const c of coords) visit(c);
  };

  if (geometry.type === 'GeometryCollection') {
    for (const g of geometry.geometries || []) {
      const res = computeFeatureBoundsAndCenter(g);
      if (res) {
        const b = res.bbox || [res.lat, res.lat, res.lon, res.lon];
        if (b[0] < minLat) minLat = b[0];
        if (b[1] > maxLat) maxLat = b[1];
        if (b[2] < minLon) minLon = b[2];
        if (b[3] > maxLon) maxLon = b[3];
      }
    }
  } else if ('coordinates' in geometry) {
    visit(geometry.coordinates);
  }

  if (!isFinite(minLat) || !isFinite(maxLat) || !isFinite(minLon) || !isFinite(maxLon)) {
    return null;
  }

  const lat = (minLat + maxLat) / 2;
  const lon = (minLon + maxLon) / 2;
  const isArea = Math.abs(maxLat - minLat) > 0.0001 || Math.abs(maxLon - minLon) > 0.0001;
  return {
    lat,
    lon,
    bbox: isArea ? [minLat, maxLat, minLon, maxLon] : undefined,
  };
}

function getFeatureProjectName(props: Record<string, any>): string {
  const candidates = [
    'NOME DO EMPREENDIMENTO',
    'NOME_EMPREENDIMENTO',
    'nome_empreendimento',
    'EMPREENDIMENTO',
    'Empreendimento',
    'NOME',
    'Nome',
    'nome',
    'name',
  ];
  for (const key of candidates) {
    const v = props[key];
    if (v !== undefined && v !== null && String(v).trim()) {
      return String(v).trim();
    }
  }
  for (const key of Object.keys(props)) {
    const normKey = normalizeAscii(key);
    if (normKey.includes('EMPREENDIMENTO') && !normKey.includes('TIPO')) {
      const v = props[key];
      if (v !== undefined && v !== null && String(v).trim()) {
        return String(v).trim();
      }
    }
  }
  return '';
}

function getFeatureLocationAddress(props: Record<string, any>): string {
  const candidates = [
    'LOCALIZAÇÃO/ENDEREÇO',
    'LOCALIZACAO/ENDERECO',
    'ENDEREÇO',
    'ENDERECO',
    'LOCALIZAÇÃO',
    'LOCALIZACAO',
    'LOGRADOURO',
    'endereco',
    'localizacao',
  ];
  for (const key of candidates) {
    const v = props[key];
    if (v !== undefined && v !== null && String(v).trim()) {
      return String(v).trim();
    }
  }
  for (const key of Object.keys(props)) {
    const normKey = normalizeAscii(key);
    if (normKey.includes('ENDERECO') || normKey.includes('LOCALIZAC') || normKey.includes('LOGRADOURO')) {
      const v = props[key];
      if (v !== undefined && v !== null && String(v).trim()) {
        return String(v).trim();
      }
    }
  }
  return '';
}

/**
 * (a) Instant local search across ALL loaded project vector layers
 * (ignoring active filters so every protocol, dispensa, or project can be located).
 */
export function searchLocalProjects(
  rawQuery: string,
  layers: GisLayer[],
  limit = 5
): UnifiedSearchResult[] {
  const normQuery = normalizeAscii(rawQuery);
  if (normQuery.length < 2) return [];

  const tokens = normQuery.split(' ').filter((t) => t.length > 0);
  if (tokens.length === 0) return [];

  // Search all loaded empreendimento vector layers (exclude Web reference/service layers)
  const projectLayers = layers.filter(
    (l) => !l.isServiceLayer && !l.ignoreGlobalFilter && Array.isArray(l.data?.features) && l.data.features.length > 0
  );

  const matches: UnifiedSearchResult[] = [];

  for (const layer of projectLayers) {
    const features = layer.data.features;
    for (let idx = 0; idx < features.length; idx++) {
      const feature = features[idx];
      if (!feature || !feature.geometry) continue;
      const props = feature.properties || {};

      const name = getFeatureProjectName(props);
      const protocolo = getFeatureDisplayProtocolo(props) || getFeatureProtocolo(props);
      const dispensa = getFeatureDispensa(props);
      const address = getFeatureLocationAddress(props);
      const municipio = getFeatureMunicipio(props);

      const normName = normalizeAscii(name);
      const normProt = normalizeAscii(protocolo);
      const normDisp = normalizeAscii(dispensa);
      const normAddr = normalizeAscii(address);
      const normMun = normalizeAscii(municipio);

      const combined = `${normName} ${normProt} ${normDisp} ${normAddr} ${normMun}`;
      if (!combined.trim()) continue;

      // Every token must match somewhere across the project's indexed fields
      let allMatched = true;
      for (const tok of tokens) {
        if (!combined.includes(tok)) {
          allMatched = false;
          break;
        }
      }
      if (!allMatched) continue;

      // Relevance ranking
      let score = 0;
      const protDigits = normProt.split('/')[0].trim();
      if (normProt && (normProt === normQuery || protDigits === normQuery)) {
        score += 130;
      } else if (normDisp && normDisp === normQuery) {
        score += 130;
      } else if (normProt && (normProt.startsWith(normQuery) || protDigits.startsWith(normQuery))) {
        score += 105;
      } else if (normDisp && normDisp.startsWith(normQuery)) {
        score += 105;
      }

      if (normName === normQuery) {
        score += 100;
      } else if (normName.startsWith(normQuery)) {
        score += 80;
      } else if (normName.includes(normQuery)) {
        score += 60;
      } else if (tokens.every((t) => normName.includes(t))) {
        score += 50;
      }

      if (normAddr && normAddr.includes(normQuery)) {
        score += 50;
      } else if (normAddr && tokens.some((t) => t.length >= 3 && normAddr.includes(t))) {
        score += 30;
      }

      if (normMun && normMun.startsWith(normQuery)) {
        score += 22;
      } else if (normMun && normMun.includes(normQuery)) {
        score += 12;
      }

      if (score <= 0) score = 15;

      const geomInfo = computeFeatureBoundsAndCenter(feature.geometry);
      if (!geomInfo) continue;

      const title = name || (protocolo ? `Protocolo ${protocolo}` : dispensa ? `Dispensa ${dispensa}` : layer.name);
      const subtitleParts: string[] = [];
      if (protocolo) subtitleParts.push(`Prot. ${protocolo}`);
      else if (dispensa) subtitleParts.push(`Disp. ${dispensa}`);
      if (municipio) subtitleParts.push(municipio);
      if (address && address.toLowerCase() !== title.toLowerCase()) {
        subtitleParts.push(address.length > 48 ? `${address.slice(0, 48)}…` : address);
      } else {
        subtitleParts.push(layer.name);
      }

      matches.push({
        id: `emp_${layer.id}_${idx}`,
        category: 'empreendimento',
        title,
        subtitle: subtitleParts.join(' · '),
        lat: geomInfo.lat,
        lon: geomInfo.lon,
        bbox: geomInfo.bbox,
        zoomHint: geomInfo.bbox ? 16 : 17,
        inSaoPaulo: true,
        score,
      });
    }
  }

  matches.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title, 'pt-BR'));
  return matches.slice(0, limit);
}

function rankMunicipalityCatalog(
  rawQuery: string,
  catalog: MunicipalitySearchEntry[],
  limit = 4
): UnifiedSearchResult[] {
  const normQuery = normalizeMunicipalityKey(rawQuery);
  if (normQuery.length < 2) return [];
  const compactQuery = normQuery.replace(/\s+/g, '');

  const results: UnifiedSearchResult[] = [];

  for (const entry of catalog) {
    const synonyms = MUNICIPALITY_SEARCH_SYNONYMS[entry.normalizedKey] || [];
    const candidateKeys = [entry.normalizedKey, ...synonyms];

    let bestScore = 0;
    for (const key of candidateKeys) {
      const compactKey = key.replace(/\s+/g, '');
      if (key === normQuery || compactKey === compactQuery) {
        bestScore = Math.max(bestScore, 110);
      } else if (key.startsWith(normQuery) || compactKey.startsWith(compactQuery)) {
        bestScore = Math.max(bestScore, 85);
      } else if (key.includes(` ${normQuery}`)) {
        bestScore = Math.max(bestScore, 68);
      } else if (key.includes(normQuery)) {
        bestScore = Math.max(bestScore, 45);
      }
    }

    if (bestScore > 0) {
      const subParts: string[] = [];
      if (entry.regiao) subParts.push(`Região de ${entry.regiao}`);
      if (entry.ugrhi) subParts.push(entry.ugrhi.split(' - ')[0]);
      subParts.push('São Paulo');

      results.push({
        id: `mun_${entry.ibgeCode || entry.normalizedKey}`,
        category: 'municipio',
        title: entry.name,
        subtitle: subParts.join(' · '),
        lat: entry.lat,
        lon: entry.lon,
        bbox: entry.bbox,
        inSaoPaulo: true,
        score: bestScore,
      });
    }
  }

  results.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title, 'pt-BR'));
  return results.slice(0, limit);
}

/**
 * Synchronous municipality search when the 645-municipality IBGE catalog is already cached.
 */
export function searchLocalMunicipalitiesSync(
  rawQuery: string,
  limit = 4
): UnifiedSearchResult[] | null {
  const catalog = getCachedMunicipalitySearchCatalogSync();
  if (!catalog) return null;
  return rankMunicipalityCatalog(rawQuery, catalog, limit);
}

/**
 * (b) Local search across the 645 SP municipalities (lazy-loading the cached IBGE GeoJSON once).
 */
export async function searchLocalMunicipalities(
  rawQuery: string,
  limit = 4
): Promise<UnifiedSearchResult[]> {
  if (normalizeMunicipalityKey(rawQuery).length < 2) return [];
  const catalog = await getMunicipalitySearchCatalog();
  if (!catalog.length) return [];
  return rankMunicipalityCatalog(rawQuery, catalog, limit);
}

/**
 * (c) ViaCEP lookup with short-TTL cache.
 */
async function fetchViaCep(cepDigits: string, signal?: AbortSignal): Promise<ViaCepResponse | null> {
  const cached = getCache(viaCepCache, cepDigits);
  if (cached !== undefined) return cached;

  try {
    const res = await fetch(`https://viacep.com.br/ws/${cepDigits}/json/`, {
      signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as ViaCepResponse;
    if (!data || data.erro === true || data.erro === 'true') {
      setCache(viaCepCache, cepDigits, null);
      return null;
    }
    setCache(viaCepCache, cepDigits, data);
    return data;
  } catch (err: any) {
    if (err?.name === 'AbortError') throw err;
    return null;
  }
}

/**
 * (d) Primary geocoder via Photon (Komoot) with SP geographic bias and partial-typing tolerance.
 */
async function searchPhoton(
  queryText: string,
  options: {
    restrictToSpBbox?: boolean;
    preferredHouseNumber?: string | null;
    signal?: AbortSignal;
    limit?: number;
  }
): Promise<UnifiedSearchResult[]> {
  const params = new URLSearchParams({
    q: queryText,
    lat: String(SP_CENTER_LAT),
    lon: String(SP_CENTER_LON),
    lang: 'default',
    limit: String(options.limit ?? 8),
  });
  if (options.restrictToSpBbox) {
    params.set('bbox', SP_PHOTON_BBOX);
  }

  try {
    const res = await fetch(`https://photon.komoot.io/api/?${params.toString()}`, {
      signal: options.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return [];
    const json = await res.json();
    const features = Array.isArray(json?.features) ? json.features : [];

    const results: UnifiedSearchResult[] = [];
    for (let i = 0; i < features.length; i++) {
      const f = features[i];
      const coords = f?.geometry?.coordinates;
      if (!Array.isArray(coords) || coords.length < 2) continue;
      const lon = Number(coords[0]);
      const lat = Number(coords[1]);
      if (!isFinite(lat) || !isFinite(lon)) continue;

      const p = f.properties || {};
      const countryCode = String(p.countrycode || '').toUpperCase();
      const countryName = normalizeAscii(p.country || '');
      if (countryCode && countryCode !== 'BR') continue;
      if (!countryCode && countryName && !countryName.includes('BRASIL') && !countryName.includes('BRAZIL')) {
        continue;
      }

      const street = String(p.street || '').trim();
      const housenumber = String(p.housenumber || '').trim();
      const name = String(p.name || '').trim();
      const district = String(p.district || p.locality || '').trim();
      const city = String(p.city || p.county || '').trim();
      const state = String(p.state || '').trim();
      const postcode = String(p.postcode || '').trim();
      const osmType = String(p.type || '').toLowerCase();

      let title = '';
      if (street && housenumber) {
        title = `${street}, ${housenumber}`;
      } else if (name && street && normalizeAscii(name) !== normalizeAscii(street)) {
        title = name;
      } else if (street) {
        title = street;
      } else if (name) {
        title = name;
      } else if (district) {
        title = district;
      } else if (city) {
        title = city;
      } else {
        continue;
      }

      const subParts: string[] = [];
      if (name && street && normalizeAscii(name) !== normalizeAscii(street)) {
        subParts.push(housenumber ? `${street}, ${housenumber}` : street);
      }
      if (district && normalizeAscii(district) !== normalizeAscii(title)) {
        subParts.push(district);
      }
      const uf = toUfAbbrev(state);
      if (city && normalizeAscii(city) !== normalizeAscii(title)) {
        subParts.push(uf ? `${city} - ${uf}` : city);
      } else if (uf) {
        subParts.push(uf);
      }
      if (postcode) {
        subParts.push(postcode);
      }

      const inSp = isInSaoPauloBounds(lat, lon, state);

      // Only preserve area bounding boxes for districts/cities/parks, not exact street addresses
      let bbox: [number, number, number, number] | undefined;
      if (
        Array.isArray(p.extent) &&
        p.extent.length === 4 &&
        !housenumber &&
        ['city', 'town', 'village', 'district', 'locality', 'county', 'state'].includes(osmType)
      ) {
        // Photon extent: [minLon, maxLat, maxLon, minLat]
        const [minLon, maxLat, maxLon, minLat] = p.extent.map(Number);
        if (isFinite(minLat) && isFinite(maxLat) && isFinite(minLon) && isFinite(maxLon)) {
          bbox = [minLat, maxLat, minLon, maxLon];
        }
      }

      let score = 60 - i * 3;
      if (inSp) score += 35;
      if (housenumber) score += 12;
      if (options.preferredHouseNumber && housenumber === options.preferredHouseNumber) {
        score += 20;
      }
      if (osmType === 'house' || osmType === 'street') score += 8;

      results.push({
        id: `ph_${p.osm_id || i}_${lat.toFixed(5)}_${lon.toFixed(5)}`,
        category: 'endereco',
        title,
        subtitle: subParts.join(' · ') || 'Brasil',
        lat,
        lon,
        bbox,
        zoomHint: housenumber ? 17 : bbox ? 15 : 16,
        inSaoPaulo: inSp,
        score,
      });
    }

    return results;
  } catch (err: any) {
    if (err?.name === 'AbortError') throw err;
    return [];
  }
}

/**
 * (e) Smart fallback via Nominatim (OSM) with Brazil country filter, SP viewbox priority, and structured address details.
 */
async function searchNominatim(
  queryOrStructured: string | { street?: string; city?: string; state?: string; postalcode?: string },
  options: {
    preferredHouseNumber?: string | null;
    signal?: AbortSignal;
    limit?: number;
  }
): Promise<UnifiedSearchResult[]> {
  const params = new URLSearchParams({
    format: 'json',
    countrycodes: 'br',
    viewbox: SP_NOMINATIM_VIEWBOX,
    addressdetails: '1',
    'accept-language': 'pt-BR,pt',
    limit: String(options.limit ?? 6),
  });

  if (typeof queryOrStructured === 'string') {
    params.set('q', queryOrStructured);
  } else {
    if (queryOrStructured.street) params.set('street', queryOrStructured.street);
    if (queryOrStructured.city) params.set('city', queryOrStructured.city);
    if (queryOrStructured.state) params.set('state', queryOrStructured.state);
    if (queryOrStructured.postalcode) params.set('postalcode', queryOrStructured.postalcode);
    params.set('country', 'Brasil');
  }

  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
      signal: options.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data)) return [];

    const results: UnifiedSearchResult[] = [];
    for (let i = 0; i < data.length; i++) {
      const item = data[i];
      const lat = Number(item.lat);
      const lon = Number(item.lon);
      if (!isFinite(lat) || !isFinite(lon)) continue;

      const addr = item.address || {};
      const road = String(addr.road || addr.pedestrian || addr.highway || addr.residential || '').trim();
      const houseNumber = String(addr.house_number || '').trim();
      const suburb = String(addr.suburb || addr.neighbourhood || addr.quarter || addr.city_district || '').trim();
      const city = String(addr.city || addr.town || addr.municipality || addr.village || '').trim();
      const state = String(addr.state || '').trim();
      const postcode = String(addr.postcode || '').trim();
      const itemName = String(item.name || '').trim();
      const itemType = String(item.addresstype || item.type || '').toLowerCase();

      let title = '';
      if (road && houseNumber) {
        title = `${road}, ${houseNumber}`;
      } else if (itemName && road && normalizeAscii(itemName) !== normalizeAscii(road)) {
        title = itemName;
      } else if (road) {
        title = road;
      } else if (itemName) {
        title = itemName;
      } else {
        title = String(item.display_name || '').split(',')[0].trim();
      }
      if (!title) continue;

      const subParts: string[] = [];
      if (itemName && road && normalizeAscii(itemName) !== normalizeAscii(road)) {
        subParts.push(houseNumber ? `${road}, ${houseNumber}` : road);
      }
      if (suburb && normalizeAscii(suburb) !== normalizeAscii(title)) {
        subParts.push(suburb);
      }
      const uf = toUfAbbrev(state);
      if (city && normalizeAscii(city) !== normalizeAscii(title)) {
        subParts.push(uf ? `${city} - ${uf}` : city);
      } else if (uf) {
        subParts.push(uf);
      }
      if (postcode) {
        subParts.push(postcode);
      }

      const inSp = isInSaoPauloBounds(lat, lon, state);

      let bbox: [number, number, number, number] | undefined;
      if (
        Array.isArray(item.boundingbox) &&
        item.boundingbox.length === 4 &&
        !houseNumber &&
        ['city', 'town', 'municipality', 'suburb', 'neighbourhood', 'quarter', 'village', 'administrative'].includes(
          itemType
        )
      ) {
        const parsed = item.boundingbox.map(Number) as [number, number, number, number];
        if (parsed.every(isFinite)) {
          bbox = parsed;
        }
      }

      let score = 58 - i * 3;
      if (inSp) score += 35;
      if (houseNumber) score += 16;
      if (options.preferredHouseNumber && houseNumber === options.preferredHouseNumber) {
        score += 24;
      }

      results.push({
        id: `nom_${item.place_id || i}_${lat.toFixed(5)}_${lon.toFixed(5)}`,
        category: 'endereco',
        title,
        subtitle: subParts.join(' · ') || 'Brasil',
        lat,
        lon,
        bbox,
        zoomHint: houseNumber ? 17 : bbox ? 15 : 16,
        inSaoPaulo: inSp,
        score,
      });
    }

    return results;
  } catch (err: any) {
    if (err?.name === 'AbortError') throw err;
    return [];
  }
}

/**
 * Deduplicates nearby/equivalent remote address results and prioritizes São Paulo state.
 */
function deduplicateAndRankAddresses(
  candidates: UnifiedSearchResult[],
  limit = 6
): UnifiedSearchResult[] {
  const sorted = [...candidates].sort((a, b) => {
    if (Boolean(b.inSaoPaulo) !== Boolean(a.inSaoPaulo)) {
      return b.inSaoPaulo ? 1 : -1;
    }
    return b.score - a.score;
  });

  const kept: UnifiedSearchResult[] = [];
  for (const item of sorted) {
    const keyTitle = normalizeAscii(item.title);
    const keySub = normalizeAscii(item.subtitle.split('·').slice(0, 2).join(' '));

    const isDup = kept.some((existing) => {
      const existingTitle = normalizeAscii(existing.title);
      const existingSub = normalizeAscii(existing.subtitle.split('·').slice(0, 2).join(' '));
      const sameLabel = existingTitle === keyTitle && existingSub === keySub;
      if (sameLabel) return true;

      const dist = distanceMeters(existing.lat, existing.lon, item.lat, item.lon);
      if (dist < 75 && (existingTitle === keyTitle || existingTitle.includes(keyTitle) || keyTitle.includes(existingTitle))) {
        return true;
      }
      return false;
    });

    if (!isDup) {
      kept.push(item);
      if (kept.length >= limit) break;
    }
  }

  return kept;
}

/**
 * Resolves a Brazilian CEP via ViaCEP and locates its exact coordinates via Photon/Nominatim.
 */
async function searchByCep(cepDigits: string, signal?: AbortSignal): Promise<UnifiedSearchResult[]> {
  const formattedCep = formatCep(cepDigits);
  const via = await fetchViaCep(cepDigits, signal);
  if (!via || !via.localidade) {
    // Fallback: ask Nominatim directly for postalcode
    const directNom = await searchNominatim({ postalcode: formattedCep }, { signal, limit: 3 });
    return directNom.map((r) => ({ ...r, isCep: true, zoomHint: 16 }));
  }

  const logradouro = (via.logradouro || '').trim();
  const bairro = (via.bairro || '').trim();
  const localidade = (via.localidade || '').trim();
  const uf = (via.uf || 'SP').trim().toUpperCase();

  const fullAddress = [logradouro, bairro, localidade, uf, 'Brasil'].filter(Boolean).join(', ');
  const isSp = uf === 'SP';

  // Try Photon first, then structured Nominatim for high precision
  let geoMatches = await searchPhoton(fullAddress, {
    restrictToSpBbox: isSp,
    signal,
    limit: 4,
  });

  if (geoMatches.length === 0) {
    geoMatches = await searchNominatim(
      {
        street: logradouro || undefined,
        city: localidade,
        state: uf,
        postalcode: formattedCep,
      },
      { signal, limit: 4 }
    );
  }

  if (geoMatches.length === 0 && logradouro) {
    geoMatches = await searchNominatim(`${logradouro}, ${localidade}, ${uf}, Brasil`, {
      signal,
      limit: 3,
    });
  }

  if (geoMatches.length === 0) {
    // Last fallback: city center so the user still lands accurately in the CEP's municipality
    geoMatches = await searchNominatim(`${localidade}, ${uf}, Brasil`, {
      signal,
      limit: 1,
    });
  }

  const best = geoMatches[0];
  if (!best) return [];

  const title = logradouro || `${localidade} - ${uf}`;
  const subParts = [bairro, `${localidade} - ${uf}`, `CEP ${formattedCep}`].filter(Boolean);

  return [
    {
      id: `cep_${cepDigits}`,
      category: 'endereco',
      title,
      subtitle: subParts.join(' · '),
      lat: best.lat,
      lon: best.lon,
      bbox: logradouro ? undefined : best.bbox,
      zoomHint: logradouro ? 16 : 13,
      isCep: true,
      inSaoPaulo: isSp,
      score: isSp ? 140 : 100,
    },
  ];
}

/**
 * Remote open-source geocoding pipeline:
 * ViaCEP (for CEPs) -> Photon (primary, SP bias) -> Nominatim (smart fallback) + cache + dedup.
 */
export async function searchRemoteAddresses(
  rawQuery: string,
  signal?: AbortSignal
): Promise<UnifiedSearchResult[]> {
  const trimmed = rawQuery.trim();
  if (trimmed.length < 3) return [];

  const cacheKey = normalizeAscii(trimmed);
  const cached = getCache(remoteSearchCache, cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  // 1. Automatic CEP detection (00000-000 or 8 digits)
  const cepDigits = extractCepDigits(trimmed);
  if (cepDigits) {
    const cepResults = await searchByCep(cepDigits, signal);
    if (!signal?.aborted) {
      setCache(remoteSearchCache, cacheKey, cepResults);
    }
    return cepResults;
  }

  // Skip remote geocoding for pure short numeric protocol numbers (e.g. "17197")
  if (/^\d{1,7}(\/\d{2,4})?$/.test(trimmed)) {
    return [];
  }

  const norm = normalizeBrazilianAddressQuery(trimmed);

  // 2. Primary Geocoding via Photon (Komoot) prioritizing SP
  let photonResults = await searchPhoton(norm.contextualQuery, {
    restrictToSpBbox: !norm.explicitNonSpState,
    preferredHouseNumber: norm.houseNumber,
    signal,
    limit: 8,
  });

  // If restricted SP search returned empty and user may be searching elsewhere in Brazil, retry nationwide
  if (photonResults.length === 0 && !norm.explicitNonSpState) {
    photonResults = await searchPhoton(norm.expanded, {
      restrictToSpBbox: false,
      preferredHouseNumber: norm.houseNumber,
      signal,
      limit: 6,
    });
  }

  // 3. Smart Fallback via Nominatim (OSM)
  const needsNominatimFallback =
    photonResults.length < 3 ||
    Boolean(norm.houseNumber) ||
    norm.isHighwayOrLoteamento ||
    (norm.houseNumber !== null && !photonResults.some((r) => r.title.includes(norm.houseNumber!)));

  let nominatimResults: UnifiedSearchResult[] = [];
  if (needsNominatimFallback) {
    nominatimResults = await searchNominatim(norm.contextualQuery, {
      preferredHouseNumber: norm.houseNumber,
      signal,
      limit: 6,
    });

    // If contextual SP query had no hits in Nominatim (e.g. street in another state without UF), retry raw expanded
    if (nominatimResults.length === 0 && norm.contextualQuery !== norm.expanded) {
      nominatimResults = await searchNominatim(norm.expanded, {
        preferredHouseNumber: norm.houseNumber,
        signal,
        limit: 5,
      });
    }
  }

  const merged = deduplicateAndRankAddresses([...photonResults, ...nominatimResults], 6);

  if (!signal?.aborted) {
    setCache(remoteSearchCache, cacheKey, merged);
  }
  return merged;
}
