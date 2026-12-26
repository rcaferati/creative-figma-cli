// Serialized into both persistent plugins. Only an empty work request
// can be retried. Never retry a task, result, permit, claim or confirmation.
export function idleRequests(channel, token, check, display = () => {}) {
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw Error('invalid-continuation')
  let poll = 0
  const delays = [150, 350, 750, 1500, 3000, 5000, 8000]
  return async function next() {
    for (let i = 0; ; i++) {
      check()
      const body = JSON.stringify({ token, poll: ++poll, retry: i > 0 })
      let response
      try {
        response = await fetch(channel.url + '/next', {
          method: 'POST', cache: 'no-store', body,
          headers: { 'Content-Type': 'application/json', 'X-Creative-Figma': channel.ticket }
        })
      } catch (error) {
        if (i >= delays.length || (error && error.name === 'AbortError')) throw error
        display('Reconnecting')
        await new Promise(resolve => setTimeout(resolve, delays[i]))
        continue
      }
      if (!response.ok) throw Error('refused')
      const message = await response.json()
      if (message.proof !== channel.proof) throw Error('unknown-host')
      check()
      if (i > 0) display('Idle')
      return message
    }
  }
}
