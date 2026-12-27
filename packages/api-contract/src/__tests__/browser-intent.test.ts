/** Which prompts start the session's cloud browser ahead of the agent (../browser-intent.ts). */
import { describe, expect, test } from 'bun:test';
import { asksForWebsite } from '../browser-intent';

describe('asksForWebsite', () => {
  test('a browser action asks for the browser', () => {
    for (const text of [
      'open example.com and tell me the page title',
      'Open https://www.amazon.com/dp/0735211299 and tell me the price.',
      'Fill the form at https://httpbin.org/forms/post with a medium pizza and submit it.',
      'Log in to https://reports.example.test/r/login as demo@example.test and tell me the id of the latest report.',
      'sign into the vendor portal and download the invoice',
      'Solve the captcha on https://www.google.com/recaptcha/api2/demo and submit.',
      'take a screenshot of the landing page',
      'click the first result for me',
      'buy two tickets for Saturday',
      'book a table for two at 8',
      'visit our competitor and list their plans',
      'browse the docs and summarize them',
    ]) {
      expect(asksForWebsite(text)).toBe(true);
    }
  });

  test('the browser named, also with one typo, asks for it', () => {
    for (const text of ['test the browser and tell me how fast it is', 'yo test your broswe we just added it', 'is the brwoser slow today']) {
      expect(asksForWebsite(text)).toBe(true);
    }
  });

  test('a web address or a question alone does not: reading a page needs no browser', () => {
    for (const text of [
      "What's the price of https://www.amazon.com/dp/0735211299?",
      'what does www.example.org say',
      'check example.com for the price',
      'Search Wikipedia for Cloud Hypervisor and give me the first sentence of the article.',
      "What are the 5 most populous countries according to Wikipedia's list of countries by population?",
      'Does headful mode help with captchas? Check.',
      'Connect my account on https://acme.example.test/a/ and tell me what my account page says.',
      'scrape the product list',
      'how does our webiste look on mobile',
    ]) {
      expect(asksForWebsite(text)).toBe(false);
    }
  });

  test('an action word that means something else is no hit', () => {
    for (const text of [
      'is cloud hypervisor open source?',
      'list the open issues in the repo',
      'summarize the book chapter by chapter',
      'notes from the summit',
      'the visitor count went up',
      'reopen the ticket in Linear',
    ]) {
      expect(asksForWebsite(text)).toBe(false);
    }
  });

  test('a prompt with no browser action does not', () => {
    for (const text of [
      '',
      'fix the failing test in the billing module',
      'write a short poem about the sea',
      'rename the variable in apps/api/src/index.ts',
      'revisit the plan for Q3',
      'what time is it in Tokyo',
      'summarize the meeting notes I attached',
    ]) {
      expect(asksForWebsite(text)).toBe(false);
    }
  });
});
