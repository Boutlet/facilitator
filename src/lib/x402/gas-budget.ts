import type { PaymentAssetV3 } from './assets';

// Redis Lua numbers cannot represent wei exactly. Add/compare decimal strings.
export const RESERVE_GAS_BUDGET_LUA = `
local function normalize(s) local t=string.gsub(s,'^0+',''); if t=='' then return '0' end; return t end
local function add(a,b)
 local out=''; local carry=0; local i=#a; local j=#b
 while i>0 or j>0 or carry>0 do
  local x=0; local y=0
  if i>0 then x=tonumber(string.sub(a,i,i)) end
  if j>0 then y=tonumber(string.sub(b,j,j)) end
  local n=x+y+carry; out=tostring(n%10)..out; carry=math.floor(n/10); i=i-1; j=j-1
 end
 return normalize(out)
end
local current=redis.call('get',KEYS[1]) or '0'
local next=add(current,ARGV[1]); local limit=normalize(ARGV[2])
if #next>#limit or (#next==#limit and next>limit) then return 0 end
redis.call('set',KEYS[1],next,'EX',172800); return 1
`;

export async function reserveGasBudget(
  asset: PaymentAssetV3,
  cost: bigint,
): Promise<boolean> {
  const { RedisClientOf } = await import('../../db/redis/redis.js');
  const day = new Date().toISOString().slice(0, 10);
  // Reservations are conservative: failed or unconfirmed submissions also count.
  const key = `x402:v3:gas:${day}:${asset.routerAddress}`;
  return (
    Number(
      await RedisClientOf().eval(
        RESERVE_GAS_BUDGET_LUA,
        1,
        key,
        cost.toString(),
        asset.dailyGasBudgetWei.toString(),
      ),
    ) === 1
  );
}
