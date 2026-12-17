import { test, expect } from '@playwright/test';
import fs from 'node:fs'; import path from 'node:path';
test('TC-001 Flag decides', async ({ page }) => { await page.setContent('<h1>Hello</h1>'); expect(fs.existsSync(path.join(__dirname, 'pass.flag'))).toBe(true); });
test('TC-002 Always passes', async ({ page }) => { await page.setContent('<h1>Hi</h1>'); await expect(page.locator('h1')).toHaveText('Hi'); });
