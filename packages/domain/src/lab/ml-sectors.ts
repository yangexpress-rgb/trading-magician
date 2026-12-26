import { SP500_MEMBERS } from '../market/sp500-members';
import { SYMBOL_RENAMES } from '../market/membership';
import { ML_SECTOR_ETFS, type MlSector } from './ml-features';

/**
 * GICS sectors for the ML feature store (spec §5, ADR 0210). Today's members
 * take their sector from the S&P 500 list. Names that left the S&P 500 or the
 * Nasdaq-100 since 2016, and Nasdaq-100 names outside the S&P 500, take the
 * hand-made list below (Yong chose a hand-made, reviewable list, 2026-12-17).
 *
 * Sectors are in today's scheme. Two GICS changes are undone by hand for the
 * dates before them, so a feature on a 2017 date sees the sector the market
 * used then. This is approximate: it covers the large moves of 2018
 * (Communication Services formed) and 2023 (payments to Financials, payroll
 * to Industrials, general merchandise to Consumer Staples), not every
 * single-company reclassification.
 */

/** The 11 GICS sectors, as the spec names them. */
export const ML_SECTORS = Object.keys(ML_SECTOR_ETFS) as readonly MlSector[];

/** First day of the 2018 GICS change (Communication Services formed). */
export const GICS_2018_FROM = '2018-09-24';
/** First day of the 2023 GICS change. */
export const GICS_2023_FROM = '2023-03-17';

const CS = 'Communication Services';
const CD = 'Consumer Discretionary';
const ST = 'Consumer Staples';
const EN = 'Energy';
const FN = 'Financials';
const HC = 'Health Care';
const IN = 'Industrials';
const IT = 'Information Technology';
const MA = 'Materials';
const RE = 'Real Estate';
const UT = 'Utilities';

/**
 * `[symbol, sector, check?]` for names without a sector in today's S&P 500
 * list, symbols as the membership history writes them. `check` marks a
 * classification that is a judgement call worth a second look.
 */
export const ML_SECTOR_HAND: readonly (readonly [string, MlSector, string?])[] = [
  ['AABA', CS, 'Altaba, the former Yahoo'],
  ['AAL', IN],
  ['AAP', CD],
  ['ABMD', HC],
  ['ADS', FN, 'Alliance Data, card issuer; IT before 2023'],
  ['ADT', IN, 'security services; GICS moved the sub-industry in 2023'],
  ['AET', HC],
  ['AGN', HC],
  ['AIV', RE],
  ['ALAB', IT],
  ['ALK', IN],
  ['ALNY', HC],
  ['ALXN', HC],
  ['AMG', FN],
  ['AMTM', IN],
  ['AN', CD],
  ['ANDV', EN],
  ['ANSS', IT],
  ['ANT', IT, 'Anthropic, AI software'],
  ['APC', EN],
  ['ARG', MA],
  ['ARM', IT],
  ['ARNC', IN],
  ['ASML', IT],
  ['ATVI', CS],
  ['AVB', RE],
  ['AYI', IN],
  ['AZN', HC],
  ['BATRA', CS],
  ['BATRK', CS],
  ['BBBY', CD],
  ['BBWI', CD],
  ['BCR', HC],
  ['BHF', FN],
  ['BIDU', CS],
  ['BIO', HC],
  ['BLDR', IN],
  ['BMRN', HC],
  ['BRCM', IT],
  ['BWA', CD],
  ['BXLT', HC],
  ['CA', IT],
  ['CAG', ST],
  ['CAM', EN],
  ['CB.2016', FN],
  ['CBS', CS],
  ['CCE', ST],
  ['CCEP', ST],
  ['CDAY', IN, 'payroll software; IT before 2023'],
  ['CE', MA],
  ['CELG', HC],
  ['CERN', HC],
  ['CHK', EN],
  ['CHKP', IT],
  ['CMA', FN],
  ['CNX', EN],
  ['COG', EN],
  ['COL', IN],
  ['COTY', ST],
  ['CPB', ST],
  ['CPGX', EN],
  ['CPRI', CD],
  ['CRWV', IT, 'CoreWeave, cloud computing'],
  ['CSRA', IT],
  ['CTL', CS],
  ['CTLT', HC],
  ['CTRA', EN],
  ['CTRP', CD],
  ['CTVA', MA],
  ['CTXS', IT],
  ['CVC', CS],
  ['CXO', EN],
  ['CZR', CD],
  ['DAY', IN],
  ['DD', MA, 'old DuPont, before the 2017 merger'],
  ['DFS', FN],
  ['DISCA', CS],
  ['DISCK', CS],
  ['DISH', CS],
  ['DNB', IN],
  ['DO', EN],
  ['DOCU', IT],
  ['DOW', MA, 'old Dow Chemical, before the 2017 merger'],
  ['DRE', RE],
  ['DXC', IT],
  ['EA', CS],
  ['EMC', IT],
  ['EMN', MA],
  ['ENDP', HC],
  ['ENPH', IT],
  ['EPAM', IT],
  ['EQR', RE],
  ['ESRX', HC],
  ['ESV', EN],
  ['ETFC', FN],
  ['ETSY', CD],
  ['EVHC', HC],
  ['FBHS', IN],
  ['FER', IN],
  ['FL', CD],
  ['FLIR', IT],
  ['FLR', IN],
  ['FLS', IN],
  ['FMC', MA],
  ['FOSL', CD],
  ['FRC', FN],
  ['FTI', EN],
  ['FTR', CS],
  ['GAS', UT],
  ['GFS', IT],
  ['GGP', RE],
  ['GMCR', ST],
  ['GME', CD],
  ['GPS', CD],
  ['GT', CD],
  ['HAR', CD],
  ['HBI', CD],
  ['HES', EN],
  ['HFC', EN],
  ['HOG', CD],
  ['HOLX', HC],
  ['HOT', CD],
  ['HP', EN],
  ['HRB', CD],
  ['INFO', IN],
  ['INSM', HC],
  ['IPG', CS],
  ['IPGP', IT],
  ['JD', CD],
  ['JEF', FN],
  ['JNPR', IT],
  ['JWN', CD],
  ['K', ST],
  ['KMX', CD],
  ['KORS', CD],
  ['KSS', CD],
  ['KSU', IN],
  ['KVUE', ST],
  ['LB', CD],
  ['LBTYA', CS],
  ['LBTYK', CS],
  ['LCID', CD],
  ['LEG', CD],
  ['LKQ', CD],
  ['LLL', IN],
  ['LLTC', IT],
  ['LM', FN],
  ['LMCA', CS],
  ['LMCK', CS],
  ['LNC', FN],
  ['LNG', EN, 'Cheniere, joins the S&P 500 2026-12-21'],
  ['LSXMA', CS],
  ['LSXMK', CS],
  ['LUMN', CS],
  ['LVLT', CS, 'Level 3, telecom treated as Communication Services throughout'],
  ['LW', ST],
  ['M', CD],
  ['MAC', RE],
  ['MAT', CD],
  ['MDB', IT],
  ['MDLN', HC, 'Medline, medical supplies'],
  ['MELI', CD],
  ['MHK', CD],
  ['MJN', ST],
  ['MKTX', FN],
  ['MNK', HC],
  ['MOH', HC],
  ['MON', MA],
  ['MRO', EN],
  ['MSTR', IT, 'Strategy; software company that mostly holds bitcoin'],
  ['MTCH', CS],
  ['MUR', EN],
  ['MXIM', IT],
  ['MYL', HC],
  ['NAVI', FN],
  ['NBIS', IT, 'Nebius, cloud computing'],
  ['NBL', EN],
  ['NFX', EN],
  ['NKTR', HC],
  ['NLSN', IN],
  ['NOV', EN],
  ['NTES', CS],
  ['NWL', CD],
  ['OGN', HC],
  ['OI', MA],
  ['PARA', CS],
  ['PAYC', IN],
  ['PBCT', FN],
  ['PBI', IN],
  ['PCL', RE],
  ['PCLN', CD],
  ['PCP', IN],
  ['PDCO', HC],
  ['PDD', CD],
  ['PENN', CD],
  ['POM', UT],
  ['POOL', CD],
  ['PRGO', HC],
  ['PSKY', CS],
  ['PTON', CD],
  ['PVH', CD],
  ['PX', MA],
  ['PXD', EN],
  ['QRTEA', CD],
  ['QRVO', IT],
  ['QVCA', CD],
  ['R', IN],
  ['RAI', ST],
  ['RHI', IN],
  ['RHT', IT],
  ['RIG', EN],
  ['RIVN', CD],
  ['RKLB', IN],
  ['RKT', FN, 'Rocket Companies, mortgages'],
  ['ROIV', HC, 'Roivant Sciences'],
  ['RRC', EN],
  ['RTN', IN],
  ['SATS', CS, 'EchoStar'],
  ['SBNY', FN],
  ['SCG', UT],
  ['SE', EN, 'Spectra Energy (not today’s Sea Ltd)'],
  ['SEDG', IT],
  ['SEE', MA],
  ['SGEN', HC],
  ['SHOP', IT],
  ['SHPG', HC],
  ['SIG', CD],
  ['SIRI', CS],
  ['SIVB', FN],
  ['SLG', RE],
  ['SN', CD, 'SharkNinja, household appliances'],
  ['SNI', CS],
  ['SOLS', MA, 'Solstice Advanced Materials, Honeywell spin-off'],
  ['SPCX', IN, 'SpaceX, aerospace'],
  ['SPLK', IT],
  ['SPLS', CD],
  ['SRCL', IN],
  ['STI', FN],
  ['STJ', HC],
  ['SWN', EN],
  ['TAP', ST],
  ['TCOM', CD],
  ['TDC', IT],
  ['TE', UT, 'TECO Energy (not today’s TE)'],
  ['TEAM', IT],
  ['TFX', HC],
  ['TGNA', CS],
  ['THC', HC],
  ['TIF', CD],
  ['TRI', IN],
  ['TRIP', CS],
  ['TSS', FN, 'Total System Services, payments; IT before 2023'],
  ['TTD', CS, 'The Trade Desk, advertising technology'],
  ['TWC', CS],
  ['TWTR', CS],
  ['TWX', CS],
  ['UA', CD],
  ['UAA', CD],
  ['UNM', FN],
  ['URBN', CD],
  ['VAR', HC],
  ['VFC', CD],
  ['VIAB', CS],
  ['VIAC', CS],
  ['VNO', RE],
  ['VNT', IT],
  ['VOD', CS],
  ['VSNT', CS, 'Versant, Comcast cable networks spin-off'],
  ['WBA', ST],
  ['WBD', CS],
  ['WCG', HC],
  ['WFM', ST],
  ['WHR', CD],
  ['WRK', MA],
  ['WU', FN],
  ['WYND', CD],
  ['XEC', EN],
  ['XL', FN],
  ['XLNX', IT],
  ['XRAY', HC],
  ['XRX', IT],
  ['YHOO', CS],
  ['ZION', FN],
  ['ZM', IT],
  ['ZS', IT],
];

/** Sector before 2018-09-24 for names that moved into Communication Services. Telecom names stay Communication Services throughout. */
export const ML_SECTOR_BEFORE_2018: Readonly<Record<string, MlSector>> = {
  ...Object.fromEntries(
    [
      'GOOGL',
      'GOOG',
      'META',
      'FB',
      'EA',
      'ATVI',
      'TTWO',
      'NTES',
      'BIDU',
      'TWTR',
      'YHOO',
      'AABA',
      'MTCH',
    ].map((s) => [s, IT]),
  ),
  ...Object.fromEntries(
    [
      'CMCSA',
      'CHTR',
      'DIS',
      'FOX',
      'FOXA',
      'NWS',
      'NWSA',
      'OMC',
      'IPG',
      'LYV',
      'NFLX',
      'DISCA',
      'DISCK',
      'DISH',
      'VIAB',
      'CBS',
      'TGNA',
      'LBTYA',
      'LBTYK',
      'SIRI',
      'LSXMA',
      'LSXMK',
      'LMCA',
      'LMCK',
      'BATRA',
      'BATRK',
      'TWX',
      'TWC',
      'CVC',
      'SNI',
      'TRIP',
    ].map((s) => [s, CD]),
  ),
};

/** Sector before 2023-03-17 for names the 2023 change moved. */
export const ML_SECTOR_BEFORE_2023: Readonly<Record<string, MlSector>> = {
  ...Object.fromEntries(
    [
      'V',
      'MA',
      'PYPL',
      'FIS',
      'FISV',
      'FI',
      'GPN',
      'JKHY',
      'FLT',
      'CPAY',
      'WU',
      'ADS',
      'TSS',
      'ADP',
      'PAYX',
      'PAYC',
      'CDAY',
      'DAY',
      'BR',
    ].map((s) => [s, IT]),
  ),
  ...Object.fromEntries(['DG', 'DLTR', 'TGT'].map((s) => [s, CD])),
};

const HAND = new Map<string, MlSector>(ML_SECTOR_HAND.map(([s, sector]) => [s, sector]));
const TODAY = new Map<string, string>(SP500_MEMBERS.map(([s, sector]) => [s, sector]));

const isSector = (s: string | undefined): s is MlSector =>
  s !== undefined && (ML_SECTORS as readonly string[]).includes(s);

/** Today's-scheme sector for a symbol, following ticker renames (FB to META); null when unknown. */
export function mlSectorNow(symbol: string): MlSector | null {
  const hand = HAND.get(symbol);
  if (hand) return hand;
  let s = symbol;
  for (let hops = 0; hops <= SYMBOL_RENAMES.length; hops++) {
    const today = TODAY.get(s);
    if (isSector(today)) return today;
    const next = SYMBOL_RENAMES.find((r) => r.from === s);
    if (!next) return null;
    s = next.to;
  }
  return null;
}

/** The sector a symbol had on `day` (YYYY-MM-DD), with the 2018 and 2023 GICS changes undone before their dates. */
export function mlSectorOn(symbol: string, day: string): MlSector | null {
  if (day < GICS_2018_FROM) {
    const old = ML_SECTOR_BEFORE_2018[symbol];
    if (old) return old;
  }
  if (day < GICS_2023_FROM) {
    const old = ML_SECTOR_BEFORE_2023[symbol];
    if (old) return old;
  }
  return mlSectorNow(symbol);
}
