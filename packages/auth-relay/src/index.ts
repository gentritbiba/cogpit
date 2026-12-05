import { createRelay, type Env } from "./relay"

export { SignIn } from "./signIn"

const relay = createRelay((input, init) => fetch(input, init))

export default {
  fetch: (request: Request, env: Env): Promise<Response> => relay(request, env),
}
