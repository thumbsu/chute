// 역할 상수. 에이전트 이름은 코드에 넣지 않고 역할만 쓴다.
// observer는 agents.role의 DB CHECK가 아직 막고 있어서, 2차에 agents 재작성 마이그레이션과 함께 켠다.
export const ROLES = ['leader', 'worker', 'observer'] as const;
export type Role = (typeof ROLES)[number];
