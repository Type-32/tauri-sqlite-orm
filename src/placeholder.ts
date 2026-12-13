/** A named value supplied when a prepared query runs: `eq(users.id, sql.placeholder('id'))` → `prepared.execute({ id: 1 })`. */
export class Placeholder<TName extends string = string> {
    constructor(readonly name: TName) {}
}

export const placeholder = <TName extends string>(name: TName) => new Placeholder(name)
