"""add locked_until to deliveries

Revision ID: a4f9c2e1b701
Revises: 1c92f276f931
Create Date: 2026-12-22 17:36:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'a4f9c2e1b701'
down_revision: Union[str, None] = '1c92f276f931'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        'deliveries',
        sa.Column('locked_until', sa.DateTime(timezone=True), nullable=True),
    )


def downgrade() -> None:
    op.drop_column('deliveries', 'locked_until')
