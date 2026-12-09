import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeSeoMetadata } from '../services/seoMetadata.js';
import { selectContentStrategy } from '../services/geminiService.js';
import { prepareYouTubeSnippet } from '../services/youtubeUploadService.js';

test('SEO metadata enforces the niche hashtag line, title limit, and 12-15 clean tags', () => {
  const metadata = normalizeSeoMetadata({
    title: '🔥 Kya aapka dimaag aapko dhoka de raha hai? A hidden psychology trick',
    description: [
      'Dark psychology aur human behavior ke searchable keywords.',
      'Chanakya niti aur success mindset Hindi.',
      'Ek aadat aapke decisions ko kaise badalti hai.',
      'Is story ka payoff aapke next choice ko badal sakta hai.',
      '#oldtag',
    ].join('\n'),
    script: 'Ek aadat aapke decisions ko kaise badalti hai. Is story ka payoff aapke next choice ko badal sakta hai.',
    tags: ['Dark Psychology Hindi', 'dark psychology hindi', 'Mindset habits hindi'],
  });

  assert.ok(Array.from(metadata.title).length < 55);
  assert.match(metadata.title, / #Shorts$/u);
  assert.equal(metadata.description.split('\n').length, 5);
  assert.equal(metadata.description.split('\n').at(-1), '#Shorts #PsychologyFacts #HindiFacts #Mindset #ChanakyaNiti');
  assert.ok(metadata.tags.length >= 12 && metadata.tags.length <= 15);
  assert.equal(new Set(metadata.tags.map((tag) => tag.toLocaleLowerCase())).size, metadata.tags.length);
  assert.ok(metadata.tags.every((tag) => tag.length <= 100 && !tag.startsWith('#')));
  assert.ok(metadata.tags.join(',').length <= 500);
});

test('YouTube upload snippet replaces unrelated hashtags and normalizes title and tags', () => {
  const snippet = prepareYouTubeSnippet({
    title: `${'Psychology mindset story '.repeat(5)}#Shorts`,
    description: [
      'Searchable dark psychology keywords.',
      'Hindi human behavior and Chanakya Niti.',
      'A concise story summary appears here.',
      'The final insight changes the next decision.',
      '#Shorts #DimaagKiBatti #BrainFacts',
    ].join('\n'),
    tags: ['dark psychology hindi', 'unique hook hindi'],
  });

  assert.ok(Array.from(snippet.title).length < 55);
  assert.match(snippet.title, / #Shorts$/u);
  assert.equal(snippet.description.split('\n').length, 5);
  assert.equal(snippet.description.split('\n').at(-1), '#Shorts #PsychologyFacts #HindiFacts #Mindset #ChanakyaNiti');
  assert.doesNotMatch(snippet.description, /DimaagKiBatti|BrainFacts/u);
  assert.ok(snippet.tags.length >= 12 && snippet.tags.length <= 15);
  assert.ok(snippet.tags.join(',').length <= 500);
});

test('Pange metadata guidance preserves winning tags and applies locked title and description templates', () => {
  const metadata = {
    title: 'The psychology behind a silent decision',
    description: 'Topic keyword line\nSummary line one.\nSummary line two.',
    script: 'A story about a silent decision and human behavior.',
    tags: ['generated tag'],
  };
  const winningTags = [
    'psychology hindi',
    'human behavior hindi',
    'dark psychology facts',
    'mindset tips hindi',
    'chanakya niti hindi',
    'decision making psychology',
    'success mindset hindi',
    'psychology facts hindi',
    'hindi life lessons',
    'behavioral psychology hindi',
    'self improvement hindi',
    'human psychology',
  ];
  const locked = normalizeSeoMetadata(metadata, {
    mode: 'locked_ecosystem',
    tagsTemplate: winningTags,
    winningSeoConfig: {
      titlePattern: 'curiosity-question',
      descriptionTemplate: '{title} | proven topic keywords',
    },
  });

  assert.match(locked.title, /\? #Shorts$/u);
  assert.deepEqual(locked.tags.slice(0, winningTags.length), winningTags);
  assert.equal(locked.description.split('\n')[0], 'The psychology behind a silent decision? | proven topic keywords');
});

test('winner-led training path uses saved topics 70 percent of the time', () => {
  const learning = {
    winningTopics: ['Topic A', 'Topic B'],
    winningHookPatterns: ['Hook A', 'Hook B'],
    topKeywords: ['keyword one', 'keyword two'],
  };
  const choices = [0.1, 0.75, 0.75];
  const winner = selectContentStrategy(learning, () => choices.shift());
  const exploration = selectContentStrategy(learning, () => 0.7);
  const noHistory = selectContentStrategy({ winningTopics: [] }, () => 0);

  assert.equal(winner.type, 'winner');
  assert.equal(winner.topic, 'Topic B');
  assert.equal(winner.hookPattern, 'Hook B');
  assert.deepEqual(winner.keywords, learning.topKeywords);
  assert.equal(exploration.type, 'explore');
  assert.equal(noHistory.type, 'explore');
});
