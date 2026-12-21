import { json } from '@sveltejs/kit';
import { LEAGUE_ID } from '$env/static/private';
import { getAllSeasonDocs, getSeasonDoc } from '$lib/fantasyDataService';
import type { PlayerEntry } from '$lib/schema';
import type { RequestHandler } from './$types';

// Lineup slots for a standard H2H points league
// Slot ID → position name
const SLOT_NAMES: Record<number, string> = {
	0: 'QB', 2: 'RB', 4: 'WR', 6: 'TE', 16: 'D/ST', 17: 'K', 23: 'FLEX', 20: 'Bench', 21: 'IR'
};

// defaultPositionId → eligible starting slot IDs
const POSITION_ELIGIBLE_SLOTS: Record<number, number[]> = {
	1:  [0],       // QB → QB
	2:  [2, 23],   // RB → RB, FLEX
	3:  [4, 23],   // WR → WR, FLEX
	4:  [6, 23],   // TE → TE, FLEX
	5:  [17],      // K → K
	16: [16],      // D/ST → D/ST
};

/** 
 * Infer a player's defaultPositionId from their actual lineup slot (for historical docs
 * that may have defaultPositionId = 0 for benched players).
 */
function inferPosition(p: PlayerEntry): number {
	if (p.defaultPositionId > 0) return p.defaultPositionId;
	// If starter slot gives us a clear position, use it
	const slotToPos: Record<number, number> = { 0: 1, 2: 2, 4: 3, 6: 4, 16: 16, 17: 5 };
	if (slotToPos[p.lineupSlotId]) return slotToPos[p.lineupSlotId];
	// FLEX could be RB/WR/TE — return 0 (unknown) for benched players
	return 0;
}

/**
 * Find the optimal projected lineup given a roster.
 * Assumes standard slot structure: 1 QB, 2 RB, 2 WR, 1 TE, 1 FLEX (RB/WR/TE), 1 D/ST, 1 K.
 * Returns the max achievable projected score and which players would start.
 */
function computeOptimalLineup(roster: PlayerEntry[]): {
	optimalProjected: number;
	optimalStarters: PlayerEntry[];
} {
	// Exclude IR slot; include bench players
	const eligible = roster.filter(p => p.lineupSlotId !== 21);

	// Build a cross-week position map: for players who appeared as starters in this dataset
	// derive their position from their slot (handles old docs with defaultPositionId=0 on bench)
	const players = eligible.map(p => ({ ...p, pos: inferPosition(p) }));

	// Group by position (skip unknown pos=0)
	const qbs  = players.filter(p => p.pos === 1).sort((a, b) => b.projectedScore - a.projectedScore);
	const rbs  = players.filter(p => p.pos === 2).sort((a, b) => b.projectedScore - a.projectedScore);
	const wrs  = players.filter(p => p.pos === 3).sort((a, b) => b.projectedScore - a.projectedScore);
	const tes  = players.filter(p => p.pos === 4).sort((a, b) => b.projectedScore - a.projectedScore);
	const ks   = players.filter(p => p.pos === 5).sort((a, b) => b.projectedScore - a.projectedScore);
	const dsts = players.filter(p => p.pos === 16).sort((a, b) => b.projectedScore - a.projectedScore);

	// Fixed single-position slots
	const fixedQB  = qbs[0]?.projectedScore ?? 0;
	const fixedK   = ks[0]?.projectedScore ?? 0;
	const fixedDST = dsts[0]?.projectedScore ?? 0;

	// FLEX: try each RB, WR, TE as FLEX candidate; take the assignment with max total
	const flexCandidates = [...rbs, ...wrs, ...tes];
	let bestSkill = 0;
	let bestStarters: PlayerEntry[] = [];

	// Guard: if no FLEX candidates at all, just take top 2 RB + 2 WR + 1 TE
	if (flexCandidates.length === 0) {
		const score = (rbs[0]?.projectedScore ?? 0) + (rbs[1]?.projectedScore ?? 0)
			+ (wrs[0]?.projectedScore ?? 0) + (wrs[1]?.projectedScore ?? 0)
			+ (tes[0]?.projectedScore ?? 0);
		bestSkill = score;
		bestStarters = [rbs[0], rbs[1], wrs[0], wrs[1], tes[0]].filter(Boolean) as PlayerEntry[];
	} else {
		for (const flexPlayer of flexCandidates) {
			const remRBs = rbs.filter(p => p !== flexPlayer);
			const remWRs = wrs.filter(p => p !== flexPlayer);
			const remTEs = tes.filter(p => p !== flexPlayer);

			const rbScore = (remRBs[0]?.projectedScore ?? 0) + (remRBs[1]?.projectedScore ?? 0);
			const wrScore = (remWRs[0]?.projectedScore ?? 0) + (remWRs[1]?.projectedScore ?? 0);
			const teScore = remTEs[0]?.projectedScore ?? 0;
			const total = rbScore + wrScore + teScore + flexPlayer.projectedScore;

			if (total > bestSkill) {
				bestSkill = total;
				const starters: PlayerEntry[] = [
					remRBs[0], remRBs[1], remWRs[0], remWRs[1], remTEs[0], flexPlayer
				].filter(Boolean) as PlayerEntry[];
				bestStarters = starters;
			}
		}
	}

	const optimalProjected = fixedQB + fixedK + fixedDST + bestSkill;
	const allOptimal = [
		qbs[0], ks[0], dsts[0], ...bestStarters
	].filter(Boolean) as PlayerEntry[];

	return { optimalProjected, optimalStarters: allOptimal };
}

export const GET: RequestHandler = async ({ url }) => {
	const teamId = parseInt(url.searchParams.get('teamId') ?? '0');
	const season = parseInt(url.searchParams.get('season') ?? '0');

	if (!teamId || !season) {
		return json({ error: 'teamId and season required' }, { status: 400 });
	}

	const [docs, seasonDoc] = await Promise.all([
		getAllSeasonDocs(LEAGUE_ID, season),
		getSeasonDoc(LEAGUE_ID, season),
	]);
	const regularSeasonWeeks = seasonDoc?.settings.regularSeasonWeeks ?? 14;
	// Mirror the same fallback used in playoffBracket.ts: use isPlayoff when present,
	// otherwise fall back to week-number comparison (handles 2019/2020 docs ingested
	// before the isPlayoff field was added).
	const regularDocs = docs.filter(d =>
		!(d.isPlayoff === true || d.scoringPeriodId > regularSeasonWeeks)
	);

	// Build a cross-week position map for bench players (pos=0 fallback)
	// If a player started at a known slot in any week, record their position
	const crossWeekPosMap = new Map<number, number>(); // playerId → defaultPositionId
	for (const doc of regularDocs) {
		for (const matchup of doc.matchups) {
			for (const side of [matchup.home, matchup.away]) {
				if (!side) continue;
				for (const p of side.roster) {
					if (p.defaultPositionId > 0 && !crossWeekPosMap.has(p.playerId)) {
						crossWeekPosMap.set(p.playerId, p.defaultPositionId);
					}
					// Also infer from non-bench starter slots
					const slotToPos: Record<number, number> = { 0: 1, 2: 2, 4: 3, 6: 4, 16: 16, 17: 5 };
					if (slotToPos[p.lineupSlotId] && !crossWeekPosMap.has(p.playerId)) {
						crossWeekPosMap.set(p.playerId, slotToPos[p.lineupSlotId]);
					}
				}
			}
		}
	}

	const weeks: Array<{
		week: number;
		actualScore: number;
		opponentScore: number;
		opponentTeamId: number;
		teamWon: boolean;
		optimalWon: boolean;
		optimalProjected: number;
		yourProjected: number;
		optimalActual: number;
		espnProjectionAccuracy: number; // optimalProjected - optimalActual
		startedVsOptimal: number; // count of players you started who match optimal starters
		totalStarters: number;
		players: Array<{
			name: string; pos: string; slot: string;
			actualScore: number; projectedScore: number;
			wasStarted: boolean; wasOptimal: boolean;
		}>;
	}> = [];

	for (const doc of regularDocs) {
		for (const matchup of doc.matchups) {
			const side = matchup.home.teamId === teamId ? matchup.home
				: matchup.away?.teamId === teamId ? matchup.away
				: null;
			if (!side) continue;

			// Opponent side for win/loss info
			const oppSide = matchup.home.teamId === teamId ? matchup.away : matchup.home;
			const opponentScore = oppSide?.totalPoints ?? 0;
			const opponentTeamId = oppSide?.teamId ?? 0;

			// Patch bench players with cross-week positions
			const roster = side.roster.map(p => ({
				...p,
				defaultPositionId: p.defaultPositionId > 0
					? p.defaultPositionId
					: (crossWeekPosMap.get(p.playerId) ?? 0)
			}));

			const actualScore = side.totalPoints;

			// Your actual starters' projected total
			const yourProjected = roster
				.filter(p => p.isStarter)
				.reduce((sum, p) => sum + p.projectedScore, 0);

			// Optimal lineup by projected score
			const { optimalProjected, optimalStarters } = computeOptimalLineup(roster);

			// What did the optimal projected starters ACTUALLY score?
			const optimalStarterIds = new Set(optimalStarters.map(p => p.playerId));
			const optimalActual = roster
				.filter(p => optimalStarterIds.has(p.playerId))
				.reduce((sum, p) => sum + p.actualScore, 0);

			// Deviation: how many of your starters match the optimal starters?
			const yourStarterIds = new Set(
				roster.filter(p => p.isStarter && p.lineupSlotId !== 21).map(p => p.playerId)
			);
			const matchingStarters = [...yourStarterIds].filter(id => optimalStarterIds.has(id)).length;
			const totalStarters = yourStarterIds.size;

			const espnProjectionAccuracy = optimalProjected - optimalActual;
			// Use score comparison — more reliable than the winner field,
			// which may be 'UNDECIDED' in docs captured before games finalized.
			const teamWon = opponentScore > 0 ? actualScore > opponentScore : false;
			const optimalWon = opponentScore > 0 ? optimalActual > opponentScore : false;

			// Player detail
			const players = roster
				.filter(p => p.lineupSlotId !== 21)
				.map(p => {
					const posId = p.defaultPositionId > 0
						? p.defaultPositionId
						: (crossWeekPosMap.get(p.playerId) ?? 0);
					const posName: Record<number, string> = { 1: 'QB', 2: 'RB', 3: 'WR', 4: 'TE', 5: 'K', 16: 'DST' };
					return {
						name: p.fullName,
						pos: posName[posId] ?? '?',
						slot: SLOT_NAMES[p.lineupSlotId] ?? 'Bench',
						actualScore: p.actualScore,
						projectedScore: p.projectedScore,
						wasStarted: p.isStarter,
						wasOptimal: optimalStarterIds.has(p.playerId),
					};
				})
				.sort((a, b) => b.projectedScore - a.projectedScore);

			weeks.push({
				week: doc.scoringPeriodId,
				actualScore,
				opponentScore,
				opponentTeamId,
				teamWon,
				optimalWon,
				optimalProjected,
				yourProjected,
				optimalActual,
				espnProjectionAccuracy,
				startedVsOptimal: matchingStarters,
				totalStarters,
				players,
			});
			break; // only one matchup per team per week
		}
	}

	weeks.sort((a, b) => a.week - b.week);

	return json({ teamId, season, weeks });
};
