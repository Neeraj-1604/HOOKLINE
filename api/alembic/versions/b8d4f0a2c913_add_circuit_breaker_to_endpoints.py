"""add circuit breaker fields to endpoints

Revision ID: b8d4f0a2c913
Revises: a4f9c2e1b701
Create Date: 2026-12-22 21:37:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'b8d4f0a2c913'
down_revision: Union[str, None] = 'a4f9c2e1b701'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        'endpoints',
        sa.Column('circuit_state', sa.Text(), server_default='closed', nullable=False),
    )
    op.add_column(
        'endpoints',
        sa.Column('consecutive_failures', sa.Integer(), server_default=sa.text('0'), nullable=False),
    )
    op.add_column(
        'endpoints',
        sa.Column('circuit_open_until', sa.DateTime(timezone=True), nullable=True),
    )
    op.create_check_constraint(
        'endpoints_circuit_state_check',
        'endpoints',
        "circuit_state IN ('closed', 'open', 'half_open')",
    )


def downgrade() -> None:
    op.drop_constraint('endpoints_circuit_state_check', 'endpoints', type_='check')
    op.drop_column('endpoints', 'circuit_open_until')
    op.drop_column('endpoints', 'consecutive_failures')
    op.drop_column('endpoints', 'circuit_state')
