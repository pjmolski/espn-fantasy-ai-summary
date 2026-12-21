import type { WeeklyMatchupDoc, SeasonDoc } from './schema';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface BracketMatchup {
	teamIdA: number;
	teamIdB: number | null; // null = prior round not yet complete
	scoreA: number | null;
	scoreB: number | null;
	winner: number | null;
	placesAtStake: [number, number];
	label: string;
}

export interface PlayoffRound {
	week: number;
	weekEnd?: number;      // set when the round spans multiple scoring periods (e.g. 2-week championship)
	onVacation: number[]; // teamIds on bye / vacation this round
	matchups: BracketMatchup[];
}

export interface PlayoffBracketState {
	seeds: Map<number, number>;     // teamId → seed
	teamBySeed: Map<number, number>; // seed → teamId
	rounds: PlayoffRound[];
	regularSeasonWeeks: number;
	numTeams: number;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getTeamScore(doc: WeeklyMatchupDoc, teamId: number): number | null {
	for (const m of doc.matchups) {
		if (m.home.teamId === teamId) return m.home.totalPoints;
		if (m.away?.teamId === teamId) return m.away.totalPoints;
	}
	return null;
}

/** Single-week matchup. */
function bm(
	teamA: number | null,
	teamB: number | null,
	doc: WeeklyMatchupDoc | undefined,
	places: [number, number],
	label: string
): BracketMatchup {
	const scoreA = (doc && teamA !== null) ? getTeamScore(doc, teamA) : null;
	const scoreB = (doc && teamB !== null) ? getTeamScore(doc, teamB) : null;
	let winner: number | null = null;
	if (teamA !== null && teamB !== null && scoreA !== null && scoreB !== null) {
		winner = scoreA > scoreB ? teamA : teamB;
	}
	return { teamIdA: teamA, teamIdB: teamB, scoreA, scoreB, winner, placesAtStake: places, label };
}

/**
 * Two-week accumulated matchup (MFFFL championship round).
 * Scores are summed across both docs. Winner is determined once doc2 is present
 * and both teams have scores in it (i.e. week 2 has at least started).
 */
function bm2(
	teamA: number | null,
	teamB: number | null,
	doc1: WeeklyMatchupDoc | undefined,
	doc2: WeeklyMatchupDoc | undefined,
	places: [number, number],
	label: string
): BracketMatchup {
	const a1 = (doc1 && teamA !== null) ? getTeamScore(doc1, teamA) : null;
	const b1 = (doc1 && teamB !== null) ? getTeamScore(doc1, teamB) : null;
	const a2 = (doc2 && teamA !== null) ? getTeamScore(doc2, teamA) : null;
	const b2 = (doc2 && teamB !== null) ? getTeamScore(doc2, teamB) : null;

	const scoreA = (a1 !== null || a2 !== null) ? (a1 ?? 0) + (a2 ?? 0) : null;
	const scoreB = (b1 !== null || b2 !== null) ? (b1 ?? 0) + (b2 ?? 0) : null;

	// Only declare a winner when week 2 scores are present (even if in-progress)
	let winner: number | null = null;
	if (teamA !== null && teamB !== null && scoreA !== null && scoreB !== null && doc2) {
		winner = scoreA > scoreB ? teamA : teamB;
	}
	return { teamIdA: teamA, teamIdB: teamB, scoreA, scoreB, winner, placesAtStake: places, label };
}

function loser(m: BracketMatchup): number | null {
	if (!m.winner || !m.teamIdB) return null;
	return m.winner === m.teamIdA ? m.teamIdB : m.teamIdA;
}

// ─── Seed computation ─────────────────────────────────────────────────────────

function computePlayoffSeeds(
	regularDocs: WeeklyMatchupDoc[],
	seasonDoc: SeasonDoc
): { seeds: Map<number, number>; teamBySeed: Map<number, number> } {
	const teamIds = seasonDoc.teams.map((t) => t.teamId);
	const wins = new Map<number, number>();
	const pts = new Map<number, number>();
	for (const id of teamIds) { wins.set(id, 0); pts.set(id, 0); }

	const sorted = [...regularDocs].sort((a, b) => a.scoringPeriodId - b.scoringPeriodId);
	for (const doc of sorted) {
		for (const m of doc.matchups) {
			pts.set(m.home.teamId, (pts.get(m.home.teamId) ?? 0) + m.home.totalPoints);
			if (m.away) {
				pts.set(m.away.teamId, (pts.get(m.away.teamId) ?? 0) + m.away.totalPoints);
				if (m.winner === 'HOME') wins.set(m.home.teamId, (wins.get(m.home.teamId) ?? 0) + 1);
				else if (m.winner === 'AWAY') wins.set(m.away.teamId, (wins.get(m.away.teamId) ?? 0) + 1);
			}
		}
	}

	const ranked = [...teamIds].sort((a, b) => {
		const wd = (wins.get(b) ?? 0) - (wins.get(a) ?? 0);
		return wd !== 0 ? wd : (pts.get(b) ?? 0) - (pts.get(a) ?? 0);
	});

	const seeds = new Map<number, number>();
	const teamBySeed = new Map<number, number>();
	ranked.forEach((id, i) => { seeds.set(id, i + 1); teamBySeed.set(i + 1, id); });
	return { seeds, teamBySeed };
}

// ─── Bracket computation ──────────────────────────────────────────────────────

/**
 * 12-team league (Hoboken Diaspora).
 *
 * R1 (1 wk):  Byes: 1,2,7,8
 *   Playoff:    #3 vs #6 · #4 vs #5
 *   Consolation: #9 vs #12 · #10 vs #11
 *
 * R2 (1 wk):  No byes
 *   W-Semis:  #1 vs W(4v5) · #2 vs W(3v6)
 *   5/6 Game: L(3v6) vs L(4v5)
 *   L-Semis:  #7 vs W(10v11) · #8 vs W(9v12)
 *   11/12 Game: L(9v12) vs L(10v11)
 *
 * R3 (1 wk):  Vacation: 5th, 6th, 11th, 12th
 *   Championship · 3rd Place · Chumpionship · 9th/10th
 */
function computePlayoffBracket12Team(
	playoffDocs: WeeklyMatchupDoc[],
	seeds: Map<number, number>,
	teamBySeed: Map<number, number>,
	regularSeasonWeeks: number
): PlayoffRound[] {
	const s = (seed: number) => teamBySeed.get(seed) ?? 0;
	const rounds: PlayoffRound[] = [];

	const r1 = playoffDocs[0];
	const r1Week = r1?.scoringPeriodId ?? (regularSeasonWeeks + 1);
	const r1Matchups: BracketMatchup[] = [
		bm(s(4), s(5), r1, [4, 5], '#4 vs #5'),  // winner feeds #1 seed in R2
		bm(s(3), s(6), r1, [3, 6], '#3 vs #6'),  // winner feeds #2 seed in R2
		bm(s(10), s(11), r1, [10, 11], '#10 vs #11'), // winner feeds #7 in R2
		bm(s(9), s(12), r1, [9, 12], '#9 vs #12'),   // winner feeds #8 in R2
	];
	rounds.push({ week: r1Week, onVacation: [s(1), s(2), s(7), s(8)], matchups: r1Matchups });

	const r2 = playoffDocs[1];
	const r2Week = r2?.scoringPeriodId ?? (r1Week + 1);
	const [m4v5, m3v6, m10v11, m9v12] = r1Matchups;
	rounds.push({
		week: r2Week,
		onVacation: [],
		matchups: [
			bm(s(1),          m4v5.winner,   r2, [1, 4],   'Semi: #1 vs W(#4/#5)'),
			bm(s(2),          m3v6.winner,   r2, [1, 4],   'Semi: #2 vs W(#3/#6)'),
			bm(loser(m4v5),   loser(m3v6),   r2, [5, 6],   '5th/6th Place'),
			bm(s(7),          m10v11.winner, r2, [7, 10],  'Chump Semi: #7 vs W(#10/#11)'),
			bm(s(8),          m9v12.winner,  r2, [7, 10],  'Chump Semi: #8 vs W(#9/#12)'),
			bm(loser(m9v12),  loser(m10v11), r2, [11, 12], '11th/12th Place'),
		]
	});

	const r3 = playoffDocs[2];
	const r3Week = r3?.scoringPeriodId ?? (r2Week + 1);
	const [mS1, mS2, m5v6, mCS1, mCS2, m11v12] = rounds[1].matchups;
	const vacation: number[] = [];
	const w5 = m5v6.winner; const l6 = loser(m5v6);
	const w11 = m11v12.winner; const l12 = loser(m11v12);
	if (w5) vacation.push(w5); if (l6) vacation.push(l6);
	if (w11) vacation.push(w11); if (l12) vacation.push(l12);
	rounds.push({
		week: r3Week,
		onVacation: vacation,
		matchups: [
			bm(mS1.winner,  mS2.winner,  r3, [1, 2],  'Championship 🏆'),
			bm(loser(mS1),  loser(mS2),  r3, [3, 4],  '3rd Place'),
			bm(mCS1.winner, mCS2.winner, r3, [7, 8],  'Chumpionship 🚽'),
			bm(loser(mCS1), loser(mCS2), r3, [9, 10], '9th/10th Place'),
		]
	});

	return rounds;
}

/**
 * 8-team league (MFFFL).
 *
 * R1 (1 wk, no byes):
 *   Playoff:     #1 vs #4 · #2 vs #3
 *   Consolation: #5 vs #8 · #6 vs #7
 *
 * Championship (2 combined wks):
 *   Playoff:     W(1v4) vs W(2v3) → 1st/2nd  ·  L(1v4) vs L(2v3) → 3rd/4th
 *   Consolation: W(5v8) vs W(6v7) → 5th/6th  ·  L(5v8) vs L(6v7) → 7th/8th
 */
function computePlayoffBracket8Team(
	playoffDocs: WeeklyMatchupDoc[],
	seeds: Map<number, number>,
	teamBySeed: Map<number, number>,
	regularSeasonWeeks: number
): PlayoffRound[] {
	const s = (seed: number) => teamBySeed.get(seed) ?? 0;
	const rounds: PlayoffRound[] = [];

	const r1 = playoffDocs[0];
	const r1Week = r1?.scoringPeriodId ?? (regularSeasonWeeks + 1);
	const r1Matchups: BracketMatchup[] = [
		bm(s(1), s(4), r1, [1, 4], '#1 vs #4'),
		bm(s(2), s(3), r1, [2, 3], '#2 vs #3'),
		bm(s(5), s(8), r1, [5, 8], '#5 vs #8'),
		bm(s(6), s(7), r1, [6, 7], '#6 vs #7'),
	];
	rounds.push({ week: r1Week, onVacation: [], matchups: r1Matchups });

	// Championship: 2 consecutive scoring periods combined
	const champDoc1 = playoffDocs[1];
	const champDoc2 = playoffDocs[2];
	const champWeek    = champDoc1?.scoringPeriodId ?? (r1Week + 1);
	const champWeekEnd = champDoc2?.scoringPeriodId ?? (champWeek + 1);

	const [m1v4, m2v3, m5v8, m6v7] = r1Matchups;
	rounds.push({
		week: champWeek,
		weekEnd: champWeekEnd,
		onVacation: [],
		matchups: [
			bm2(m1v4.winner,  m2v3.winner,  champDoc1, champDoc2, [1, 2], 'Championship 🏆'),
			bm2(loser(m1v4),  loser(m2v3),  champDoc1, champDoc2, [3, 4], '3rd Place'),
			bm2(m5v8.winner,  m6v7.winner,  champDoc1, champDoc2, [5, 6], 'Chumpionship 🚽'),
			bm2(loser(m5v8),  loser(m6v7),  champDoc1, champDoc2, [7, 8], '7th/8th Place'),
		]
	});

	return rounds;
}

/** Main entry point — dispatches to the correct bracket format based on league size. */
export function computePlayoffBracket(
	allDocs: WeeklyMatchupDoc[],
	seasonDoc: SeasonDoc
): PlayoffBracketState {
	const regularSeasonWeeks = seasonDoc.settings.regularSeasonWeeks;
	// Fall back to counting teams from the season doc's teams array if teamCount wasn't
	// stored correctly (e.g. older MongoDB docs before the espnApi fix).
	const numTeams = seasonDoc.teamCount > 0 ? seasonDoc.teamCount : seasonDoc.teams.length;
	// Use isPlayoff field when present; fall back to week-number comparison for
	// docs ingested before the field was added (e.g. 2019/2020 seasons).
	const isPlayoffDoc = (d: WeeklyMatchupDoc) =>
		d.isPlayoff === true || d.scoringPeriodId > regularSeasonWeeks;
	const regularDocs = allDocs.filter((d) => !isPlayoffDoc(d));
	const playoffDocs = allDocs
		.filter(isPlayoffDoc)
		.sort((a, b) => a.scoringPeriodId - b.scoringPeriodId);

	const { seeds, teamBySeed } = computePlayoffSeeds(regularDocs, seasonDoc);

	const rounds = numTeams === 8
		? computePlayoffBracket8Team(playoffDocs, seeds, teamBySeed, regularSeasonWeeks)
		: computePlayoffBracket12Team(playoffDocs, seeds, teamBySeed, regularSeasonWeeks);

	return { seeds, teamBySeed, rounds, regularSeasonWeeks, numTeams };
}

/** Get the bracket round containing a specific scoring period (handles multi-week rounds). */
export function getPlayoffRoundForWeek(
	bracket: PlayoffBracketState,
	week: number
): PlayoffRound | null {
	return bracket.rounds.find((r) => week >= r.week && week <= (r.weekEnd ?? r.week)) ?? null;
}
