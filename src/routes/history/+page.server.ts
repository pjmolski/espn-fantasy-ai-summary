import { getAllSeasons, getAllMatchupsAllSeasons } from '$lib/fantasyDataService';
import historicalMatchups from '$lib/historicalMatchups.json';
import { computePlayoffBracket } from '$lib/playoffBracket';
import { LEAGUE_ID } from '$env/static/private';
import type { WeeklyMatchupDoc } from '$lib/schema';

export async function load() {
	const [allSeasons, allDocs] = await Promise.all([
		getAllSeasons(LEAGUE_ID),   // newest first
		getAllMatchupsAllSeasons(LEAGUE_ID),
	]);

	// ── Name + logo maps ──────────────────────────────────────────────────────
	type TeamMeta = { name: string; logoUrl?: string };
	const seasonMetaMap = new Map<number, Map<number, TeamMeta>>();
	for (const s of allSeasons) {
		const m = new Map<number, TeamMeta>();
		for (const t of s.teams) m.set(t.teamId, { name: t.name, logoUrl: t.logoUrl });
		seasonMetaMap.set(s.seasonId, m);
	}
	// Inject historical season team name maps (2013–2018) — Hoboken only
	if (LEAGUE_ID === '615364') for (const [seasonStr, data] of Object.entries(historicalMatchups as Record<string, { teams: Record<string, string>; matchups: unknown[] }>)) {
		const seasonId = parseInt(seasonStr);
		if (!seasonMetaMap.has(seasonId)) {
			const m = new Map<number, TeamMeta>();
			for (const [idStr, name] of Object.entries(data.teams)) {
				m.set(parseInt(idStr), { name });
			}
			seasonMetaMap.set(seasonId, m);
		}
	}

	const currentTeams = (allSeasons[0]?.teams ?? [])
		.map(t => ({ teamId: t.teamId, name: t.name, logoUrl: t.logoUrl }))
		.sort((a, b) => a.teamId - b.teamId);

	const nameFor = (seasonId: number, teamId: number) =>
		seasonMetaMap.get(seasonId)?.get(teamId)?.name
		?? currentTeams.find(t => t.teamId === teamId)?.name
		?? `Team ${teamId}`;

	const DEFAULT_LOGO = 'https://g.espncdn.com/lm-static/ffl/images/ffl-shield-icon.svg';
	const logoFor = (seasonId: number, teamId: number) =>
		seasonMetaMap.get(seasonId)?.get(teamId)?.logoUrl
		?? currentTeams.find(t => t.teamId === teamId)?.logoUrl
		?? DEFAULT_LOGO;

	// ── Synthetic docs from historical HTML matchup data — Hoboken only ────────
	type SyntheticMatchup = { away: { teamId: number; totalPoints: number }; home: { teamId: number; totalPoints: number }; winner: string };
	type SyntheticDoc = { seasonId: number; leagueId: string; scoringPeriodId: number; matchups: SyntheticMatchup[] };
	const historicalDocs: SyntheticDoc[] = [];
	if (LEAGUE_ID === '615364') for (const [seasonStr, data] of Object.entries(historicalMatchups as Record<string, { teams: Record<string, string>; matchups: { week: number; awayId: number; awayScore: number; homeId: number; homeScore: number; winner: string }[] }>)) {
		const seasonId = parseInt(seasonStr);
		// Group by week
		const byWeek = new Map<number, SyntheticMatchup[]>();
		for (const m of data.matchups) {
			if (!byWeek.has(m.week)) byWeek.set(m.week, []);
			byWeek.get(m.week)!.push({ away: { teamId: m.awayId, totalPoints: m.awayScore }, home: { teamId: m.homeId, totalPoints: m.homeScore }, winner: m.winner });
		}
		for (const [week, matchups] of byWeek) {
			historicalDocs.push({ seasonId, leagueId: LEAGUE_ID, scoringPeriodId: week, matchups });
		}
	}
	// Merge: historical first, then MongoDB docs (MongoDB wins for 2019+)
	const allDocsExtended = [...historicalDocs, ...allDocs];

	// ── Group docs by season ──────────────────────────────────────────────────
	const docsBySeason = new Map<number, WeeklyMatchupDoc[]>();
	for (const doc of allDocs) {
		if (!docsBySeason.has(doc.seasonId)) docsBySeason.set(doc.seasonId, []);
		docsBySeason.get(doc.seasonId)!.push(doc);
	}

	// ── Canonical matchup list ────────────────────────────────────────────────
	// Single source of truth for H2H records, weekPerf, and game stats.
	// Regular-season weeks: raw ESPN docs (allDocsExtended, all eras).
	// Playoff weeks for MongoDB seasons (2019+): computePlayoffBracket, so the
	// custom Chumpionship bracket seeding overrides ESPN's default pairings.
	type CanonicalMatchup = {
		seasonId: number; week: number;
		teamAId: number; teamAScore: number;
		teamBId: number; teamBScore: number;
		winnerId: number | 'TIE';
	};
	const canonicalMatchups: CanonicalMatchup[] = [];

	// Regular-season weeks (historical JSON docs have no isPlayoff field — pass through)
	for (const doc of allDocsExtended) {
		if ((doc as any).isPlayoff) continue;
		for (const m of doc.matchups) {
			if (!m.away || m.winner === 'UNDECIDED') continue;
			const winnerId: number | 'TIE' = m.winner === 'TIE' ? 'TIE' :
				(m.winner.toLowerCase() === 'home' ? m.home.teamId : m.away.teamId);
			canonicalMatchups.push({
				seasonId: doc.seasonId, week: doc.scoringPeriodId,
				teamAId: m.home.teamId, teamAScore: m.home.totalPoints,
				teamBId: m.away.teamId, teamBScore: m.away.totalPoints,
				winnerId,
			});
		}
	}

	// Playoff weeks — use custom bracket results
	// Also build a week-context map: seasonId-week → 'championship' | 'semifinals' | 'playoff'
	const playoffContextMap = new Map<string, 'championship' | 'semifinals' | 'playoff'>();

	for (const seasonDoc of allSeasons) {
		const docs = docsBySeason.get(seasonDoc.seasonId) ?? [];
		try {
			const bracket = computePlayoffBracket(docs, seasonDoc);
			// Classify rounds: last = championship, second-to-last = semifinals, rest = playoff
			const rounds = bracket.rounds;
			if (rounds.length > 0) {
				const champWeek = rounds[rounds.length - 1].week;
				const semiWeek  = rounds.length >= 2 ? rounds[rounds.length - 2].week : null;
				for (const round of rounds) {
					const ctx = round.week === champWeek ? 'championship'
					          : semiWeek !== null && round.week === semiWeek ? 'semifinals'
					          : 'playoff';
					playoffContextMap.set(`${seasonDoc.seasonId}-${round.week}`, ctx);
				}
			}
			for (const round of rounds) {
				for (const matchup of round.matchups) {
					if (matchup.teamIdB === null || matchup.winner === null ||
					    matchup.scoreA === null || matchup.scoreB === null) continue;
					canonicalMatchups.push({
						seasonId: seasonDoc.seasonId, week: round.week,
						teamAId: matchup.teamIdA, teamAScore: matchup.scoreA,
						teamBId: matchup.teamIdB, teamBScore: matchup.scoreB,
						winnerId: matchup.winner,
					});
				}
			}
		} catch { /* skip incomplete seasons */ }
	}

	// ── Season results (champions + chumpions per season) ────────────────────
	type Finisher = { teamId: number; teamName: string; logoUrl?: string };
	type SeasonResult = {
		seasonId: number;
		championshipWeek: number;
		historical?: boolean;
		first?: Finisher;
		second?: Finisher;
		third?: Finisher;
		chumpion?: Finisher;
	};

	const seasonResults: SeasonResult[] = [];
	for (const seasonDoc of allSeasons) {
		const docs = docsBySeason.get(seasonDoc.seasonId) ?? [];
		try {
			const bracket = computePlayoffBracket(docs, seasonDoc);
			const r3 = bracket.rounds.at(-1);
			if (!r3) continue;

			// R3 matchups: [Championship, 3rd Place, Chumpionship, 9th/10th]
			const [champGame, thirdGame, chumpGame] = r3.matchups;

			const finisher = (id: number | null, sId: number): Finisher | undefined =>
				id ? { teamId: id, teamName: nameFor(sId, id), logoUrl: logoFor(sId, id) } : undefined;

			const loserOf = (m: typeof champGame) =>
				m.winner && m.teamIdA && m.teamIdB
					? (m.winner === m.teamIdA ? m.teamIdB : m.teamIdA)
					: null;

			const result: SeasonResult = {
				seasonId: seasonDoc.seasonId,
				championshipWeek: r3.week,
				first:    finisher(champGame?.winner ?? null, seasonDoc.seasonId),
				second:   finisher(loserOf(champGame), seasonDoc.seasonId),
				third:    finisher(thirdGame?.winner ?? null, seasonDoc.seasonId),
				chumpion: finisher(chumpGame?.winner ?? null, seasonDoc.seasonId),
			};
			// Only include seasons with at least a champion
			if (result.first) seasonResults.push(result);
		} catch { /* skip incomplete seasons */ }
	}

	// ── Static historical seasons (pre-2019, no API data) ────────────────────
	// Only applies to Hoboken Diaspora (league 615364). Other leagues start empty.
	const STATIC_HISTORICAL: SeasonResult[] = LEAGUE_ID !== '615364' ? [] : [
		{ seasonId: 2018, championshipWeek: 17, historical: true,
		  first:    { teamId: 7,  teamName: 'Dave The Dad',                       logoUrl: 'https://g.espncdn.com/s/ffllm/logos/CatsAndDogs/cats_dogs-2.svg' },
		  second:   { teamId: 6,  teamName: 'GLUEY GIANT SLAYER',                 logoUrl: 'https://g.espncdn.com/s/ffllm/logos/BlitznBears-MartinLaksman/bears-01.svg' },
		  third:    { teamId: 12, teamName: 'Team French',                         logoUrl: DEFAULT_LOGO },
		  chumpion: { teamId: 9,  teamName: 'Gurl Just Wants To Have Fun',         logoUrl: 'https://g.espncdn.com/lm-static/logo-packs/ffl/BlitznBears-MartinLaksman/bears-02.svg' },
		},
		{ seasonId: 2017, championshipWeek: 17, historical: true,
		  first:    { teamId: 3,  teamName: 'King of the Wind',                    logoUrl: DEFAULT_LOGO },
		  second:   { teamId: 8,  teamName: 'Julio Franco, Chipper Jones',         logoUrl: DEFAULT_LOGO },
		  third:    { teamId: 2,  teamName: 'Quarterback Sneak',                   logoUrl: 'https://i.imgur.com/ri3g4hb.png' },
		  chumpion: { teamId: 1,  teamName: 'Clowney McQuestion',                  logoUrl: 'https://i.pinimg.com/736x/dc/3f/e8/dc3fe87bc20e6203b44f168b438691d8---nfl-draft-falcons-football.jpg' },
		},
		{ seasonId: 2016, championshipWeek: 17, historical: true,
		  first:    { teamId: 12, teamName: 'Team French',                         logoUrl: DEFAULT_LOGO },
		  second:   { teamId: 11, teamName: 'Matthew "Ice" Bounty Hunter',         logoUrl: DEFAULT_LOGO },
		  third:    { teamId: 3,  teamName: 'King of the Wind',                    logoUrl: DEFAULT_LOGO },
		  chumpion: { teamId: 1,  teamName: 'Clinty McEastwood',                   logoUrl: 'https://i.pinimg.com/736x/dc/3f/e8/dc3fe87bc20e6203b44f168b438691d8---nfl-draft-falcons-football.jpg' },
		},
		{ seasonId: 2015, championshipWeek: 17, historical: true,
		  first:    { teamId: 8,  teamName: 'Julio "Franco, Chipper" Jones',       logoUrl: DEFAULT_LOGO },
		  second:   { teamId: 6,  teamName: 'Taming of the Glue',                 logoUrl: DEFAULT_LOGO },
		  third:    { teamId: 4,  teamName: "Stafford's Staff",                    logoUrl: DEFAULT_LOGO },
		  chumpion: { teamId: 9,  teamName: 'As Impressive As Declan',             logoUrl: 'https://vignette3.wikia.nocookie.net/christmasspecials/images/a/a3/Yukon.jpg/revision/latest?cb=20120724062049' },
		},
		{ seasonId: 2014, championshipWeek: 17, historical: true,
		  first:    { teamId: 8,  teamName: 'Hash Driveway',                       logoUrl: DEFAULT_LOGO },
		  second:   { teamId: 7,  teamName: 'Dead Wrong Dave',                    logoUrl: DEFAULT_LOGO },
		  third:    { teamId: 11, teamName: 'Eleven Angry Men',                   logoUrl: 'https://i.imgur.com/meH2Y6I.jpg' },
		  chumpion: { teamId: 2,  teamName: 'Intentional Grounding',               logoUrl: 'https://imgur.com/ggxcS4a.jpg' },
		},
		{ seasonId: 2013, championshipWeek: 17, historical: true,
		  first:    { teamId: 9,  teamName: 'Caught Red Hernandez',                logoUrl: DEFAULT_LOGO },
		  second:   { teamId: 5,  teamName: 'Churchill Polar Bears',               logoUrl: 'https://i.imgur.com/COOhSjS.jpg' },
		  third:    { teamId: 1,  teamName: 'Clowny McQuestion',                   logoUrl: DEFAULT_LOGO },
		  chumpion: { teamId: 11, teamName: "Schrodinger's Kaepernick",             logoUrl: 'https://i.imgur.com/O3YkZaw.jpg' },
		},
		{ seasonId: 2012, championshipWeek: 17, historical: true,
		  first:    { teamId: 1,  teamName: 'Cloney McStudent',                    logoUrl: 'https://i.imgur.com/h6lWf.png' },
		  second:   { teamId: 7,  teamName: 'Don Cheadle and the Rice Beds',       logoUrl: 'https://i.imgur.com/YTMR3.gif' },
		  third:    { teamId: 8,  teamName: "My Couch Pulls Out But I Don't",      logoUrl: DEFAULT_LOGO },
		  chumpion: { teamId: 2,  teamName: 'The Abominable Snowmen',              logoUrl: 'https://i.imgur.com/BkE2m.png' },
		},
	];
	seasonResults.push(...STATIC_HISTORICAL);
	seasonResults.sort((a, b) => b.seasonId - a.seasonId);

	// ── Winningest & chumpiest tallies ────────────────────────────────────────
	const champYears = new Map<number, number[]>();
	const chumpYears = new Map<number, number[]>();
	for (const sr of seasonResults) {
		if (sr.first) {
			if (!champYears.has(sr.first.teamId)) champYears.set(sr.first.teamId, []);
			champYears.get(sr.first.teamId)!.push(sr.seasonId);
		}
		if (sr.chumpion) {
			if (!chumpYears.has(sr.chumpion.teamId)) chumpYears.set(sr.chumpion.teamId, []);
			chumpYears.get(sr.chumpion.teamId)!.push(sr.seasonId);
		}
	}
	const currentLogoFor = (teamId: number) => currentTeams.find(t => t.teamId === teamId)?.logoUrl;
	const currentNameFor = (teamId: number) => currentTeams.find(t => t.teamId === teamId)?.name ?? `Team ${teamId}`;

	const winniestTeams = [...champYears.entries()]
		.sort((a, b) => b[1].length - a[1].length)
		.map(([teamId, years]) => ({ teamId, teamName: currentNameFor(teamId), logoUrl: currentLogoFor(teamId), count: years.length, years: [...years].sort((a, b) => a - b) }));

	const chumpiestTeams = [...chumpYears.entries()]
		.sort((a, b) => b[1].length - a[1].length)
		.map(([teamId, years]) => ({ teamId, teamName: currentNameFor(teamId), logoUrl: currentLogoFor(teamId), count: years.length, years: [...years].sort((a, b) => a - b) }));

	// ── All-time H2H records ──────────────────────────────────────────────────
	type H2HRec = { t1w: number; t2w: number; ties: number };
	const h2hMap = new Map<string, H2HRec>();
	for (const cm of canonicalMatchups) {
		const lo = Math.min(cm.teamAId, cm.teamBId);
		const hi = Math.max(cm.teamAId, cm.teamBId);
		const key = `${lo}-${hi}`;
		if (!h2hMap.has(key)) h2hMap.set(key, { t1w: 0, t2w: 0, ties: 0 });
		const rec = h2hMap.get(key)!;
		if (cm.winnerId === 'TIE') { rec.ties++; }
		else { if (cm.winnerId === lo) rec.t1w++; else rec.t2w++; }
	}
	const h2hSerialized: Record<string, H2HRec> = Object.fromEntries(h2hMap);

	// ── Rivalry lists ─────────────────────────────────────────────────────────
	const allPairs = [...h2hMap.entries()]
		.map(([key, rec]) => {
			const [lo, hi] = key.split('-').map(Number);
			const total = rec.t1w + rec.t2w + rec.ties;
			return {
				team1Id: lo,
				team1Name: currentNameFor(lo),
				team1Logo: currentLogoFor(lo),
				team2Id: hi,
				team2Name: currentNameFor(hi),
				team2Logo: currentLogoFor(hi),
				wins1: rec.t1w, wins2: rec.t2w, ties: rec.ties, total,
			};
		})
		.filter(r => r.total >= 3);

	const tightestRivalries = [...allPairs]
		.sort((a, b) => {
			const dA = Math.abs(a.wins1 - a.wins2), dB = Math.abs(b.wins1 - b.wins2);
			return dA !== dB ? dA - dB : b.total - a.total;
		})
		.slice(0, 10);

	const lopsidedRivalries = [...allPairs]
		.sort((a, b) => {
			const rA = Math.abs(a.wins1 - a.wins2) / a.total;
			const rB = Math.abs(b.wins1 - b.wins2) / b.total;
			return rB !== rA ? rB - rA : b.total - a.total;
		})
		.slice(0, 10);

	// ── Blowouts & barn burners ───────────────────────────────────────────────
	type GameStat = {
		seasonId: number; week: number;
		winnerName: string; winnerScore: number; winnerLogo?: string;
		loserName: string; loserScore: number; loserLogo?: string;
		delta: number; combined: number;
	};

	const gameStats: GameStat[] = [];
	for (const cm of canonicalMatchups) {
		if (cm.winnerId === 'TIE') continue;
		const wId = cm.winnerId;
		const lId = cm.winnerId === cm.teamAId ? cm.teamBId : cm.teamAId;
		const wScore = cm.winnerId === cm.teamAId ? cm.teamAScore : cm.teamBScore;
		const lScore = cm.winnerId === cm.teamAId ? cm.teamBScore : cm.teamAScore;
		gameStats.push({
			seasonId: cm.seasonId, week: cm.week,
			winnerName: nameFor(cm.seasonId, wId), winnerScore: wScore, winnerLogo: logoFor(cm.seasonId, wId),
			loserName:  nameFor(cm.seasonId, lId), loserScore: lScore, loserLogo:  logoFor(cm.seasonId, lId),
			delta: wScore - lScore, combined: wScore + lScore,
		});
	}

	const blowouts    = [...gameStats].sort((a, b) => b.delta    - a.delta).slice(0, 10);
	const barnBurners = [...gameStats].sort((a, b) => b.combined - a.combined).slice(0, 10);

	const earliestSeason = null; // Full history back to 2012 via static data

	// ── Performance by week (W-L per week slot across all seasons) ─────────────
	const weekPerf: Record<number, Record<number, { wins: number; losses: number; winSeasons: number[]; lossSeasons: number[] }>> = {};
	for (const cm of canonicalMatchups) {
		if (cm.winnerId === 'TIE') continue;
		const { seasonId: yr, week: wk, teamAId, teamBId, winnerId } = cm;
		const loserId = winnerId === teamAId ? teamBId : teamAId;
		weekPerf[winnerId] ??= {};
		weekPerf[winnerId][wk] ??= { wins: 0, losses: 0, winSeasons: [], lossSeasons: [] };
		weekPerf[winnerId][wk].wins++;
		weekPerf[winnerId][wk].winSeasons.push(yr);
		weekPerf[loserId] ??= {};
		weekPerf[loserId][wk] ??= { wins: 0, losses: 0, winSeasons: [], lossSeasons: [] };
		weekPerf[loserId][wk].losses++;
		weekPerf[loserId][wk].lossSeasons.push(yr);
	}

	// ── Mount Rushmore: all-time best lineup per fantasy team ──────────────────
	// Uses allDocs (MongoDB / 2019+) only — historical JSON lacks player data.
	// defaultPositionId: 1=QB 2=RB 3=WR 4=TE 5=K 16=D/ST
	type MrSlot = {
		label: string; playerId: number; fullName: string;
		totalPoints: number; seasons: number[]; games: number;
		medal?: '🥇' | '🥈' | '🥉';
	};
	type MountRushmoreRow = { teamId: number; teamName: string; logoUrl?: string; lineup: MrSlot[] };

	const mrMap2 = new Map<number, Map<number, { fullName: string; pts: number; seasons: Set<number>; posId: number; games: number }>>();
	for (const t of currentTeams) mrMap2.set(t.teamId, new Map());

	for (const doc of allDocs) {
		for (const matchup of doc.matchups) {
			for (const side of [matchup.home, matchup.away]) {
				if (!side?.roster) continue;
				const teamBucket = mrMap2.get(side.teamId);
				if (!teamBucket) continue;
				for (const p of side.roster) {
					if (!p.isStarter) continue;
					if (!teamBucket.has(p.playerId)) {
						teamBucket.set(p.playerId, { fullName: p.fullName, pts: 0, seasons: new Set(), posId: p.defaultPositionId, games: 0 });
					}
					const entry = teamBucket.get(p.playerId)!;
					entry.pts += p.actualScore;
					entry.seasons.add(doc.seasonId);
					entry.games++;
				}
			}
		}
	}

	const mountRushmore: MountRushmoreRow[] = currentTeams.map(t => {
		const bucket = mrMap2.get(t.teamId) ?? new Map();
		const all = [...bucket.entries()].map(([playerId, e]) => ({
			playerId, fullName: e.fullName,
			totalPoints: Math.round(e.pts * 100) / 100,
			seasons: [...e.seasons].sort((a, b) => a - b),
			posId: e.posId, games: e.games,
		}));

		const byPos = (posId: number) =>
			all.filter(p => p.posId === posId).sort((a, b) => b.totalPoints - a.totalPoints);

		const qbs  = byPos(1);
		const rbs  = byPos(2);
		const wrs  = byPos(3);
		const tes  = byPos(4);
		const ks   = byPos(5);
		const dsts = byPos(16);

		// FLEX: 3rd RB vs 4th WR — whichever scored more
		const flexRb = rbs[2];
		const flexWr = wrs[3];
		const flex = flexRb && flexWr
			? (flexRb.totalPoints >= flexWr.totalPoints ? flexRb : flexWr)
			: (flexRb ?? flexWr ?? undefined);

		const slot = (label: string, p: typeof all[0] | undefined): MrSlot | null =>
			p ? { label, playerId: p.playerId, fullName: p.fullName, totalPoints: p.totalPoints, seasons: p.seasons, games: p.games } : null;

		const lineup: MrSlot[] = [
			slot('QB',  qbs[0]),
			slot('RB',  rbs[0]),
			slot('RB',  rbs[1]),
			slot('WR',  wrs[0]),
			slot('WR',  wrs[1]),
			slot('WR',  wrs[2]),
			slot('TE',  tes[0]),
			slot('FLX', flex),
			slot('DST', dsts[0]),
			slot('K',   ks[0]),
		].filter((s): s is MrSlot => s !== null);

		// Assign medals to top 3 scorers across the lineup
		const ranked = [...lineup].sort((a, b) => b.totalPoints - a.totalPoints);
		const medals: ['🥇', '🥈', '🥉'] = ['🥇', '🥈', '🥉'];
		for (let i = 0; i < 3 && i < ranked.length; i++) {
			ranked[i].medal = medals[i];
		}

		return { teamId: t.teamId, teamName: t.name, logoUrl: t.logoUrl, lineup };
	}).sort((a, b) => a.teamName.localeCompare(b.teamName));

	// ── All-time stats table ─────────────────────────────────────────────────
	type AllTimeStatsRow = {
		teamId: number; teamName: string; logoUrl?: string;
		w: number; l: number; pct: number;
		pf: number; pa: number; apf: number; apa: number;
		hi: number; lo: number;
		hiLabel: string; loLabel: string;
		lrW: number; lrL: number; lrT: number;
		streak: string; seed: number;
	};

	const atW   = new Map<number, number>();
	const atL   = new Map<number, number>();
	const atPF  = new Map<number, number>();
	const atPA  = new Map<number, number>();
	const atHi  = new Map<number, number>();
	const atLo  = new Map<number, number>();
	const atHiSeason = new Map<number, number>();
	const atHiWeek   = new Map<number, number>();
	const atLoSeason = new Map<number, number>();
	const atLoWeek   = new Map<number, number>();
	const atGames = new Map<number, number>();
	const atLrW = new Map<number, number>();
	const atLrL = new Map<number, number>();
	const atLrT = new Map<number, number>();

	for (const t of currentTeams) {
		atW.set(t.teamId, 0); atL.set(t.teamId, 0);
		atPF.set(t.teamId, 0); atPA.set(t.teamId, 0);
		atHi.set(t.teamId, 0); atLo.set(t.teamId, Infinity);
		atGames.set(t.teamId, 0);
		atLrW.set(t.teamId, 0); atLrL.set(t.teamId, 0); atLrT.set(t.teamId, 0);
	}

	// Per-week score map for league record
	const atWeekScores = new Map<string, Map<number, number>>();

	for (const cm of canonicalMatchups) {
		for (const [myId, myScore, oppScore] of [
			[cm.teamAId, cm.teamAScore, cm.teamBScore],
			[cm.teamBId, cm.teamBScore, cm.teamAScore],
		] as [number, number, number][]) {
			if (!atW.has(myId)) continue; // only track currentTeams
			atPF.set(myId, (atPF.get(myId) ?? 0) + myScore);
			atPA.set(myId, (atPA.get(myId) ?? 0) + oppScore);
			const prevHi = atHi.get(myId) ?? 0;
			if (myScore > prevHi) {
				atHi.set(myId, myScore);
				atHiSeason.set(myId, cm.seasonId);
				atHiWeek.set(myId, cm.week);
			}
			const prevLo = atLo.get(myId) ?? Infinity;
			if (myScore < prevLo) {
				atLo.set(myId, myScore);
				atLoSeason.set(myId, cm.seasonId);
				atLoWeek.set(myId, cm.week);
			}
			atGames.set(myId, (atGames.get(myId) ?? 0) + 1);
			if (cm.winnerId === myId)           atW.set(myId, (atW.get(myId) ?? 0) + 1);
			else if (cm.winnerId !== 'TIE') atL.set(myId, (atL.get(myId) ?? 0) + 1);
		}
		// Build per-week score map for LR (include all teams in that week)
		const wKey = `${cm.seasonId}-${cm.week}`;
		if (!atWeekScores.has(wKey)) atWeekScores.set(wKey, new Map());
		const ws = atWeekScores.get(wKey)!;
		ws.set(cm.teamAId, cm.teamAScore);
		ws.set(cm.teamBId, cm.teamBScore);
	}

	// League record (all-play) across all weeks
	for (const ws of atWeekScores.values()) {
		const entries = [...ws.entries()];
		for (const [myId, myScore] of entries) {
			if (!atLrW.has(myId)) continue;
			for (const [otherId, otherScore] of entries) {
				if (otherId === myId) continue;
				if (myScore > otherScore)      atLrW.set(myId, (atLrW.get(myId) ?? 0) + 1);
				else if (myScore < otherScore) atLrL.set(myId, (atLrL.get(myId) ?? 0) + 1);
				else                           atLrT.set(myId, (atLrT.get(myId) ?? 0) + 1);
			}
		}
	}

	// Streak: sort recent-first, accumulate until type changes
	const atSorted = [...canonicalMatchups].sort((a, b) =>
		a.seasonId !== b.seasonId ? b.seasonId - a.seasonId : b.week - a.week
	);
	const atStreaks = new Map<number, { type: 'W' | 'L'; count: number }>();
	const atStreakDone = new Set<number>();
	for (const cm of atSorted) {
		for (const [myId, result] of [
			[cm.teamAId, cm.winnerId === cm.teamAId ? 'W' : cm.winnerId === 'TIE' ? null : 'L'],
			[cm.teamBId, cm.winnerId === cm.teamBId ? 'W' : cm.winnerId === 'TIE' ? null : 'L'],
		] as [number, 'W' | 'L' | null][]) {
			if (result === null || !atW.has(myId) || atStreakDone.has(myId)) continue;
			const cur = atStreaks.get(myId);
			if (!cur) {
				atStreaks.set(myId, { type: result, count: 1 });
			} else if (cur.type === result) {
				cur.count++;
			} else {
				atStreakDone.add(myId);
			}
		}
	}

	function atWeekLabel(seasonId: number | undefined, week: number | undefined): string {
		if (seasonId === undefined || week === undefined) return '';
		const ctx = playoffContextMap.get(`${seasonId}-${week}`);
		if (ctx === 'championship') return `Season ${seasonId} Championship Game`;
		if (ctx === 'semifinals')   return `Season ${seasonId} Semifinals`;
		if (ctx === 'playoff')      return `Season ${seasonId} Playoff Week ${week}`;
		return `Season ${seasonId} Week ${week}`;
	}

	const allTimeStats: AllTimeStatsRow[] = currentTeams.map(t => {
		const w  = atW.get(t.teamId) ?? 0;
		const l  = atL.get(t.teamId) ?? 0;
		const pf = atPF.get(t.teamId) ?? 0;
		const pa = atPA.get(t.teamId) ?? 0;
		const g  = atGames.get(t.teamId) ?? 0;
		const lo = atLo.get(t.teamId);
		const strk = atStreaks.get(t.teamId);
		return {
			teamId: t.teamId, teamName: t.name, logoUrl: t.logoUrl,
			w, l, pct: (w + l) > 0 ? w / (w + l) : 0,
			pf, pa,
			apf: g > 0 ? pf / g : 0,
			apa: g > 0 ? pa / g : 0,
			hi: atHi.get(t.teamId) ?? 0,
			lo: lo === undefined || lo === Infinity ? 0 : lo,
			hiLabel: atWeekLabel(atHiSeason.get(t.teamId), atHiWeek.get(t.teamId)),
			loLabel: atWeekLabel(atLoSeason.get(t.teamId), atLoWeek.get(t.teamId)),
			lrW: atLrW.get(t.teamId) ?? 0,
			lrL: atLrL.get(t.teamId) ?? 0,
			lrT: atLrT.get(t.teamId) ?? 0,
			streak: strk ? `${strk.type}${strk.count}` : '—',
			seed: 0,
		};
	});
	allTimeStats.sort((a, b) => b.w !== a.w ? b.w - a.w : b.pf - a.pf);
	allTimeStats.forEach((r, i) => { r.seed = i + 1; });

	return {
		currentTeams,
		allSeasonIds: allSeasons.map(s => s.seasonId),
		earliestSeason,
		seasonResults,
		winniestTeams,
		chumpiestTeams,
		h2hSerialized,
		tightestRivalries,
		lopsidedRivalries,
		blowouts,
		barnBurners,
		weekPerf,
		allTimeStats,
		mountRushmore,
	};
}
