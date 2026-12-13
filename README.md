# Saamne - Phase 1

Google login, profile, opposite-gender matching, chat, Skip, 13-message unlock, photo send, Report/Block.

## Folder structure (GitHub repo me aisa hi rakhna)
```
server.js
package.json
public/index.html
```
Purane repo ("Partner") me server.js aur package.json replace karo, aur index.html ko `public/` folder me daalo.

## Step 1: Google Client ID banao (free)
1. https://console.cloud.google.com par jao, naya project banao.
2. APIs & Services > OAuth consent screen: External chuno, app name daalo, save karo.
3. Credentials > Create credentials > OAuth client ID > Application type: **Web application**.
4. **Authorized JavaScript origins** me apni site ka URL daalo, jaise `https://partner-p41j.onrender.com`
   (local test ke liye `http://localhost:3000` bhi add kar sakte ho).
5. Create dabao, jo **Client ID** mile use copy karo.

## Step 2: Render par deploy
1. GitHub par files push karo.
2. Render > apni Web Service > Environment me ye add karo:
   - `GOOGLE_CLIENT_ID` = tumhari Client ID
3. Build command: `npm install`, Start command: `npm start`
4. Deploy ke baad site kholo aur Google se login karke test karo (2 alag phones/accounts chahiye, ek male ek female).

## Local run
```
npm install
GOOGLE_CLIENT_ID=your_id npm start
```

## Rules jo code me hain (server.js ke top par badal sakte ho)
- Unlock: kul 13 messages, aur har insaan ne kam se kam 3 bheje hon (`UNLOCK_TOTAL`, `UNLOCK_MIN_EACH`).
- 3 alag logon se report aane par account auto-suspend (`REPORTS_TO_BAN`).
- Skip karne ke baad 2 minute tak wahi insaan dobara match nahi hoga.
- Receive hui photo blur hoti hai, tap karne par dikhti hai.
- Partner ki Google photo unlock hone ke baad hi dikhti hai.
- Photos server par save nahi hoti, sirf aage relay hoti hain.

## Dhyan do
- Render free tier par disk ephemeral hai: redeploy ya restart par `data/db.json` (profiles, blocks, bans) mit sakta hai. Lambe time ke liye database (jaise free MongoDB Atlas ya Render Postgres) lagana padega. Ye Phase 2 me kar sakte hain.
- Free tier 15 min inactivity ke baad so jaata hai, pehla load slow hoga.
- Gender self-declared hai, verify nahi ho sakta.
