// Interests a student can pick (3 to 6) to be matched with people who share them.
// [id, name, an icebreaker question shown when both picked it]
export const INTERESTS = [
  [1, "Cricket", "Who is your all-time favourite cricketer?"],
  [2, "Football", "Which club do you support, and why?"],
  [3, "Anime", "Which anime would you recommend to a beginner?"],
  [4, "Movies and series", "What's the last series you couldn't stop watching?"],
  [5, "Music", "What song is on repeat for you right now?"],
  [6, "Gaming", "What are you playing these days?"],
  [7, "Coding and tech", "What are you building or learning right now?"],
  [8, "Books", "Which book would you give a friend?"],
  [9, "Food", "Best cheap food spot near campus?"],
  [10, "Travel", "Best place you've been to so far?"],
  [11, "Photography", "Phone or camera? What do you like to shoot?"],
  [12, "Fitness", "Morning workout or evening workout?"],
  [13, "Art and design", "What do you like to create the most?"],
  [14, "Debate", "Give me any topic and I'll take the other side."],
  [15, "Startups and business", "If you had to start a business tomorrow, what would it be?"],
  [16, "Exams and study tips", "What's your best trick for exam week?"],
  [17, "Clubs and events", "Which campus club or event is worth joining?"],
  [18, "Late-night talk", "What keeps you up late at night?"],
  [19, "Faculty gossip", "Which lecture catchphrase could you recite in your sleep?"],
];
export const INTEREST_IDS = new Set(INTERESTS.map((i) => i[0]));
