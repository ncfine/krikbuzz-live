import type { MatchTeams } from './types.js';

export const DEMO_MATCH_ID = 'demo';
export const DEMO_MATCH_TITLE = 'Mumbai Mavericks vs Bengaluru Blasters';

export const DEMO_TEAMS: MatchTeams = {
  home: {
    name: 'Mumbai Mavericks',
    shortName: 'MUM',
    players: [
      'Aarav Mehta',
      'Rohan Kulkarni',
      'Kabir Nair',
      'Vikram Deshmukh',
      'Siddharth Rao',
      'Ishaan Verma',
      'Nikhil Joshi',
      'Pranav Patil',
      'Devansh Shah',
      'Tarun Menon',
      'Arjun Bhat'
    ]
  },
  away: {
    name: 'Bengaluru Blasters',
    shortName: 'BLR',
    players: [
      'Karthik Gowda',
      'Rishi Hegde',
      'Anirudh Shetty',
      'Varun Reddy',
      'Manav Kapoor',
      'Nitin Krishnan',
      'Harshvardhan Iyer',
      'Sameer Kulkarni',
      'Deepak Sharma',
      'Yashwant Pai',
      'Surya Prakash'
    ]
  }
};
