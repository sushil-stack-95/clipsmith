import { llm, parseJSON } from '../server/llm.js';

async function test() {
  const res = await llm(
    'You are a viral YouTube Shorts marketer for "The 1% Mindset" channel. Write an ultra-engaging description with a curiosity gap and high-converting hashtags. Return ONLY JSON: {"description":"2-3 punchy curiosity-inducing sentences with strong hook and call-to-action","hashtags":["the1percentmindset","shorts","mindset","psychology","viral","focus","discipline"]}',
    'Short Title: Short Form Memory Loss\nTranscript: If you are scrolling right now, what was the three reels ago? If you cannot remember, short form is designed like crack. There is no memory, and without memory there is no learning.'
  );
  console.log(parseJSON(res.text));
}

test();
