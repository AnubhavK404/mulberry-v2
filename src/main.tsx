import { Devvit, useState, useAsync, useInterval } from '@devvit/public-api';

type OpenTDBQuestion = {
  question: string;
  correct_answer: string;
  incorrect_answers: string[];
};

type Question = {
  text: string;
  choices: string[];
  correctAnswerIndex: number;
};

type LeaderboardEntry = {
  member: string;
  score: number;
};

const LEADERBOARD_KEY = 'mulberry_global_leaderboard';
const RESET_JOB_NAME = 'leaderboard_reset';
const POINTS_PER_CORRECT = 2;
const MAX_ROUNDS = 10;
const SECONDS_PER_ROUND = 15;
const FEEDBACK_TICKS = 2;
const API_URL = 'https://opentdb.com/api.php?amount=49&category=9&difficulty=medium&type=multiple';

const C = {
  brand: '#821ED4',
  spotifyGreen: '#1DB954',
  bg: '#121212',
  card: '#1E1E1E',
  cardBorder: '#282828',
  textPrimary: '#F8F9FA',
  textSecondary: '#A0A0A0',
  red: '#FF4500',
  orange: '#FF5700',
  white: '#FFFFFF',
};

Devvit.configure({
  redditAPI: true,
  redis: true,
  http: true,
});

// autonomous daily reset job
try {
  Devvit.addSchedulerJob({
    name: RESET_JOB_NAME,
    onRun: async (_, context) => {
      await context.redis.del(LEADERBOARD_KEY);
    },
  });
} catch (e) {
  console.log('Scheduler job registration skipped (already defined)');
}

// ensures the job is scheduled on install or update
Devvit.addTrigger({
  event: 'AppInstall',
  onEvent: async (_, context) => {
    await context.scheduler.runJob({
      name: RESET_JOB_NAME,
      cron: '0 0 * * *', // midnight daily
    });
  },
});

Devvit.addTrigger({
  event: 'AppUpgrade',
  onEvent: async (_, context) => {
    await context.scheduler.runJob({
      name: RESET_JOB_NAME,
      cron: '0 0 * * *',
    });
  },
});

Devvit.addMenuItem({
  label: 'Spawn Mulberryy Quiz',
  location: 'subreddit',
  forUserType: 'moderator',
  onPress: async (_event, context) => {
    const { reddit, ui } = context;
    ui.showToast('Creating Quiz Post...');
    try {
      const subreddit = await reddit.getCurrentSubreddit();
      await reddit.submitPost({
        title: 'Mulberryy Trivia',
        subredditName: subreddit.name,
        preview: (
          <vstack padding="large" alignment="middle center" backgroundColor={C.bg}>
            <image url="logo.png" imageWidth="100px" imageHeight="100px" resizeMode="fit" />
            <spacer size="small" />
            <text size="large" weight="bold" color={C.textPrimary}>Mulberryy Trivia</text>
          </vstack>
        ),
      });
      ui.showToast('Post created!');
    } catch (e) {
      console.error('Failed to create post:', e);
      ui.showToast('Failed to create post!');
    }
  },
});

function decodeHtml(html: string): string {
  const map: Record<string, string> = {
    '&quot;': '"', '&#039;': "'", '&amp;': '&', '&lt;': '<', '&gt;': '>',
    '&eacute;': 'é', '&uuml;': 'ü', '&ouml;': 'ö', '&auml;': 'ä',
    '&iacute;': 'í', '&ntilde;': 'ñ'
  };
  return html
    .replace(/&[#\w]+;/g, (match) => map[match] || match)
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function processQuestions(raw: OpenTDBQuestion[]): Question[] {
  return shuffle(raw).slice(0, MAX_ROUNDS).map((q) => {
    const allChoices = shuffle([...q.incorrect_answers, q.correct_answer].map(decodeHtml));
    return {
      text: decodeHtml(q.question),
      choices: allChoices,
      correctAnswerIndex: allChoices.indexOf(decodeHtml(q.correct_answer)),
    };
  });
}

Devvit.addCustomPostType({
  name: 'Mulberryy Quiz',
  height: 'tall',
  render: (context) => {
    const [page, setPage] = useState<string>('home');
    const [score, setScore] = useState(0);
    const [currentQ, setCurrentQ] = useState(0);
    const [timeLeft, setTimeLeft] = useState(SECONDS_PER_ROUND);
    const [feedbackCount, setFeedbackCount] = useState(0);
    const [lastCorrect, setLastCorrect] = useState(false);
    const [lastTimedOut, setLastTimedOut] = useState(false);
    const [gameQuestions, setGameQuestions] = useState<Question[]>([]);
    const [lbKey, setLbKey] = useState(0);

    const { data: username } = useAsync(async () => {
      const u = await context.reddit.getCurrentUsername();
      return u ?? 'Guest';
    });

    const { data: topPlayers } = useAsync(async () => {
      const data = await context.redis.zRange(LEADERBOARD_KEY, 0, 9, { by: 'rank', reverse: true });
      return (data ?? []) as LeaderboardEntry[];
    }, { depends: [lbKey] });

    const { data: playerRank } = useAsync(async () => {
      if (page !== 'result' || !username) return null;
      const rank = await context.redis.zRank(LEADERBOARD_KEY, username);
      const total = await context.redis.zCard(LEADERBOARD_KEY);
      if (rank === undefined) return null;
      return { position: total - rank, total };
    }, { depends: [page] });

    const timer = useInterval(async () => {
      if (page === 'quiz') {
        const isCritical = 1 >= timeLeft;
        if (isCritical) {
          setLastTimedOut(true);
          setLastCorrect(false);
          setFeedbackCount(FEEDBACK_TICKS);
          setTimeLeft(0);
          setPage('feedback');
        } else {
          setTimeLeft((t) => t - 1);
        }
      } else if (page === 'feedback') {
        const isDone = 1 >= feedbackCount;
        if (isDone) {
          const isGameOver = currentQ >= (MAX_ROUNDS - 1);
          if (isGameOver) {
            const hasScore = score > 0;
            if (hasScore && username) {
              await context.redis.zIncrBy(LEADERBOARD_KEY, username, score);
            }
            timer.stop();
            setPage('result');
          } else {
            setCurrentQ((q) => q + 1);
            setTimeLeft(SECONDS_PER_ROUND);
            setPage('quiz');
          }
        } else {
          setFeedbackCount((c) => c - 1);
        }
      } else if (page !== 'loading') {
        timer.stop();
      }
    }, 1000);

    const getSessionToken = async (user: string): Promise<string | undefined> => {
      const key = `token:${user}`;
      let token = await context.redis.get(key);
      if (!token) {
        try {
          const res = await fetch('https://opentdb.com/api_token.php?command=request');
          const data = await res.json() as { token: string };
          if (data.token) {
            token = data.token;
            await context.redis.set(key, token, { expiration: new Date(Date.now() + 6 * 60 * 60 * 1000) });
          }
        } catch (e) {
          console.error('Failed to fetch session token:', e);
        }
      }
      return token;
    };

    const startGame = async () => {
      setPage('loading');
      setScore(0);
      setCurrentQ(0);
      try {
        const user: string = username || 'guest';
        let token = await getSessionToken(user);
        
        let url = `${API_URL}${token ? `&token=${token}` : ''}`;
        let response = await fetch(url);
        let data = await response.json() as { response_code: number, results: OpenTDBQuestion[] };

        // Handle Token Expired (3) or Token Empty (4)
        if (data.response_code === 3 || data.response_code === 4) {
          console.log(`Token issue (code ${data.response_code}), resetting...`);
          const resetUrl = `https://opentdb.com/api_token.php?command=reset&token=${token}`;
          await fetch(resetUrl);
          // Re-fetch once
          response = await fetch(url);
          data = await response.json() as { response_code: number, results: OpenTDBQuestion[] };
        }

        const hasEnough = (data?.results?.length ?? 0) >= MAX_ROUNDS;
        if (hasEnough) {
          setGameQuestions(processQuestions(data.results));
          setPage('quiz');
          setTimeLeft(SECONDS_PER_ROUND);
          timer.start();
        } else {
          setPage('home');
        }
      } catch {
        setPage('home');
      }
    };

    const handleAnswer = (idx: number) => {
      if (page !== 'quiz') return;
      const correct = idx === gameQuestions[currentQ].correctAnswerIndex;
      if (correct) setScore((s) => s + POINTS_PER_CORRECT);
      setLastCorrect(correct);
      setLastTimedOut(false);
      setFeedbackCount(FEEDBACK_TICKS);
      setPage('feedback');
    };

    if (page === 'loading') {
      return (
        <vstack grow alignment="center middle" backgroundColor={C.bg} gap="medium">
          <image url="logo.png" imageWidth="80px" imageHeight="80px" resizeMode="fit" />
          <text size="large" weight="bold" color={C.textPrimary}>LOADING EXPERIENCE...</text>
          <text size="small" color={C.textSecondary}>Spotify-inspired interface loading</text>
        </vstack>
      );
    }

    if (page === 'home') {
      const userDisplay = `u/${username ?? '...'}`;
      const themeColor = C.brand;

      return (
        <vstack grow alignment="center top" padding="large" gap="medium" backgroundColor={C.bg}>
          <vstack padding="small" cornerRadius="full" border="thick" borderColor={themeColor}>
            <image url="logo.png" imageWidth="100px" imageHeight="100px" resizeMode="fit" />
          </vstack>
          
          <vstack alignment="center middle">
            <text size="xxlarge" weight="bold" color={C.textPrimary}>MULBERRYY</text>
          </vstack>

          <vstack padding="large" cornerRadius="large" backgroundColor={C.card} alignment="center middle" width="100%" border="thin" borderColor={themeColor}>
             <text color={C.textSecondary} size="xsmall" weight="bold">CONNECTED AS</text>
             <text size="xlarge" weight="bold" color={C.textPrimary}>{userDisplay}</text>
          </vstack>

          <vstack gap="medium" width="100%">
            <button appearance="primary" onPress={startGame} width="100%" size="large">START MATCH</button>
            <button appearance="secondary" onPress={() => { setLbKey(k => k + 1); setPage('leaderboard'); }} width="100%">LEADERBOARD</button>
          </vstack>
          
          <spacer grow />
          <text size="xsmall" color={C.textSecondary} alignment="center">created by u/anubhavss</text>
        </vstack>
      );
    }

    if (page === 'quiz' && gameQuestions.length > 0) {
      const q = gameQuestions[currentQ];
      const themeColor = C.brand;

      const progVal = (timeLeft / SECONDS_PER_ROUND) * 100;
      const progress = `${progVal}%`;
      const isUrgent = 5 >= timeLeft;
      const barColor = isUrgent ? C.red : themeColor;
      const roundText = `ROUND ${currentQ + 1} OF 10`;
      const scoreText = `${score} PTS`;
      const pWidth = progress as any;

      return (
        <vstack grow padding="small" gap="small" backgroundColor={C.bg}>
          <hstack alignment="middle" padding="medium" backgroundColor={C.card} cornerRadius="medium" height="60px" border="thin" borderColor={themeColor}>
            <image url="logo.png" imageWidth="36px" imageHeight="36px" resizeMode="fit" />
            <spacer size="small" />
            <vstack grow>
               <text weight="bold" color={C.textPrimary} size="medium">MULBERRYY</text>
               <text color={C.textSecondary} size="xsmall">{roundText}</text>
            </vstack>
            <text weight="bold" color={themeColor} size="large">{scoreText}</text>
          </hstack>

          <vstack gap="none" padding="small">
            <vstack height="6px" width="100%" backgroundColor={C.cardBorder} cornerRadius="full">
              <vstack height="100%" width={pWidth} backgroundColor={barColor} cornerRadius="full" />
            </vstack>
          </vstack>

          <vstack grow alignment="center middle" padding="medium" minHeight="120px">
            <text size="xlarge" weight="bold" alignment="center" wrap color={C.textPrimary}>{q.text}</text>
          </vstack>

          <vstack gap="small" padding="small">
            {q.choices.map((choice, i) => (
              <button key={i.toString()} appearance="secondary" onPress={() => handleAnswer(i)} size="large" width="100%">{choice}</button>
            ))}
          </vstack>
        </vstack>
      );
    }

    if (page === 'feedback') {
      const q = gameQuestions[currentQ];
      const correct = q.choices[q.correctAnswerIndex];
      const statusColor = (lastTimedOut || !lastCorrect) ? C.red : C.spotifyGreen;
      const isCorrectText = lastCorrect ? "CORRECT!" : "INCORRECT";
      const statusText = lastTimedOut ? "TIME'S UP!" : isCorrectText;
      const statusBg = lastCorrect ? "#0C1F0E" : "#1F0C0C"; 
      const feedbackTimerText = `Next round in ${feedbackCount}s...`;
      
      return (
        <vstack grow alignment="center middle" padding="large" gap="large" backgroundColor={statusBg}>
          <image url="logo.png" imageWidth="80px" imageHeight="80px" resizeMode="fit" />
          <text size="xxlarge" weight="bold" color={statusColor}>{statusText}</text>
          <vstack backgroundColor={C.bg} padding="large" cornerRadius="large" width="100%" alignment="center middle" border="thin" borderColor={statusColor}>
            <text size="xsmall" color={C.textSecondary} weight="bold">THE CORRECT ANSWER</text>
            <text weight="bold" color={C.textPrimary} size="large" alignment="center" wrap>{correct}</text>
          </vstack>
          <text color={C.textSecondary} size="small">{feedbackTimerText}</text>
        </vstack>
      );
    }

    if (page === 'result') {
      const finalScoreText = `${score} PTS`;
      const rankPosText = playerRank ? `RANKED #${playerRank.position}` : '';
      const totalPlayersText = playerRank ? `Out of ${playerRank.total} players` : '';
      return (
        <vstack grow alignment="center middle" padding="large" gap="large" backgroundColor={C.bg}>
          <image url="logo.png" imageWidth="100px" imageHeight="100px" resizeMode="fit" />
          <text size="xxlarge" weight="bold" color={C.spotifyGreen}>FINISHED!</text>
          <vstack padding="large" cornerRadius="large" backgroundColor={C.card} alignment="center middle" width="100%" border="thin" borderColor={C.cardBorder}>
             <text size="xsmall" color={C.textSecondary} weight="bold">MATCH PERFORMANCE</text>
             <text size="xxlarge" weight="bold" color={C.spotifyGreen}>{finalScoreText}</text>
          </vstack>
          {playerRank && (
            <vstack alignment="center middle" padding="medium" border="thin" borderColor={C.brand} cornerRadius="medium" width="100%" backgroundColor="#161216">
               <text color={C.textPrimary} weight="bold" size="large">{rankPosText}</text>
               <text size="small" color={C.textSecondary}>{totalPlayersText}</text>
            </vstack>
          )}
          <button appearance="primary" onPress={startGame} width="100%" size="large">PLAY AGAIN</button>
          <button appearance="secondary" onPress={() => setPage('home')} width="100%">CLOSE</button>
        </vstack>
      );
    }

    if (page === 'leaderboard') {
      const hasPlayers = topPlayers && topPlayers.length > 0;
      const leaderboardContent = hasPlayers ? topPlayers.map((p, i) => {
        const isSpecial = 3 > i;
        const rankColor = isSpecial ? C.spotifyGreen : C.textSecondary;
        const isLast = (topPlayers.length - 1) === i;
        const borderType = isLast ? "none" : "thin";
        const rankNumText = `${i + 1}`;
        const scoreNumText = `${p.score}`;
        return (
          <hstack key={i.toString()} padding="medium" alignment="middle" border={borderType as any} borderColor={C.cardBorder} height="48px">
            <text weight="bold" color={rankColor} width="30px" size="medium">{rankNumText}</text>
            <text grow color={C.textPrimary} weight="bold">{p.member}</text>
            <text weight="bold" color={C.spotifyGreen}>{scoreNumText}</text>
          </hstack>
        );
      }) : (
        <vstack grow alignment="center middle" padding="large">
          <text color={C.textSecondary}>Syncing rankings...</text>
        </vstack>
      );

      return (
        <vstack grow padding="small" gap="small" backgroundColor={C.bg}>
          <hstack alignment="middle" padding="medium" border="thin" borderColor={C.cardBorder} cornerRadius="medium">
             <image url="logo.png" imageWidth="32px" imageHeight="32px" resizeMode="fit" />
             <spacer size="small" />
             <vstack grow>
                <text size="large" weight="bold" color={C.textPrimary}>HALL OF FAME</text>
                <text size="xsmall" color={C.textSecondary}>RESETS DAILY AT 00:00 UTC</text>
             </vstack>
             <button icon="close" onPress={() => setPage('home')} size="small" />
          </hstack>
          <vstack border="thin" borderColor={C.cardBorder} cornerRadius="medium" padding="none" grow backgroundColor={C.card}>
             {leaderboardContent}
          </vstack>
          <button appearance="primary" onPress={() => setPage('home')} size="large">BACK</button>
        </vstack>
      );
    }

    return <vstack grow alignment="center middle" backgroundColor={C.bg}><text color={C.textSecondary}>Initializing Autonomous Ecosystem...</text></vstack>;
  },
});

export default Devvit;
